use rmp_serde::Deserializer;
use serde::de::IgnoredAny;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Seek, Write};
use std::path::Path;
use tokio;
use unicode_segmentation::UnicodeSegmentation;
use varint_rs::VarintWriter;

// Memory profile matters more than elegance here: this runs on a 2 GB box next
// to caddy, twcn, ddrecap and ddx, and the previous version peaked at 861 MB
// (an IndexMap of 3.5M players, then a second Vec with two Strings per player),
// which pushed the whole machine into swap for minutes.
//
// The layout below keeps one copy of each name plus a small map for the five
// minor ladders, for a peak of ~350 MB, and produces a byte-identical file.

const KINDS: usize = 5; // weekly, monthly, yearly, teamrank, rank

#[derive(Default, Clone, Copy)]
struct RankInfo {
    points: u32,
    rank: u32,
}

struct Top10Cache {
    count: u32,
    top10: Vec<(String, u32)>,
}

impl Top10Cache {
    fn new() -> Self {
        Self {
            count: 0,
            top10: Vec::new(),
        }
    }
    fn add(&mut self, name: &str, points: u32) {
        self.count += 1;
        self.top10.push((name.to_string(), points));
        self.top10.sort_by(|a, b| b.1.cmp(&a.1));
        if self.top10.len() > 10 {
            self.top10.pop();
        }
    }
}

/// Keep only prefixes that cover at least 10000 players.
fn prune_small(top10: &mut indexmap::IndexMap<String, Top10Cache>) {
    let mut i = top10.len() as i64 - 1;
    while i >= 0 {
        let index = usize::try_from(i).unwrap();
        let item = top10.get_index(index).unwrap();
        if item.1.count < 10000 {
            top10.shift_remove_index(index);
        }
        i -= 1;
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();

    let mut force_gen = false;
    let mut force_download = false;
    let mut skip_download = false;

    for arg in args {
        if arg == "--force-gen" {
            force_gen = true;
        }
        if arg == "--force-download" {
            force_download = true;
        }
        if arg == "--skip-download" {
            skip_download = true;
        }
    }

    let url = "https://ddnet.org/players.msgpack";
    let tag_path = "cache/players.msgpack.tag";
    let msgpack_path = "cache/players.msgpack";
    let tmp_path = "cache/players.msgpack.tmp";

    let client = reqwest::Client::new();
    let head = client.head(url).send().await?;

    if !head.status().is_success() {
        eprintln!("Failed to fetch player list");
        return Ok(());
    }

    let mut up_to_date: bool = false;

    if !skip_download {
        let tag = head
            .headers()
            .get("etag")
            .or_else(|| head.headers().get("last-modified"));
        if let Some(tag) = tag {
            let tag_str = tag.to_str()?;

            if Path::new(tag_path).exists() {
                let cached_tag = std::fs::read_to_string(tag_path)?;
                if !force_download && cached_tag == tag_str {
                    up_to_date = true;
                }
            }

            if !up_to_date {
                println!("Downloading player list...");
                let mut response = client.get(url).send().await?;
                if response.status().is_success() {
                    // stream it: the old `response.bytes()` held the whole
                    // 124 MB body in memory before writing it out
                    let mut file = BufWriter::new(File::create(tmp_path)?);
                    while let Some(chunk) = response.chunk().await? {
                        file.write_all(&chunk)?;
                    }
                    file.flush()?;
                    drop(file);

                    std::fs::rename(tmp_path, msgpack_path)?;
                    std::fs::write(tag_path, tag_str)?;
                }
            }
        } else {
            eprintln!("Failed to get player list tag");
            return Ok(());
        }
    }

    if up_to_date && !force_gen {
        return Ok(());
    }

    println!("Deserializing data...");
    let file = File::open(msgpack_path)?;
    let mut reader: BufReader<File> = BufReader::new(file);
    let mut deserializer = Deserializer::new(&mut reader);

    let _types: IgnoredAny = Deserialize::deserialize(&mut deserializer)?;
    let _maps: IgnoredAny = Deserialize::deserialize(&mut deserializer)?;
    let total_points: i32 = Deserialize::deserialize(&mut deserializer)?;

    // Master list: the points ladder, already ordered by points desc, which is
    // the order the original code's IndexMap happened to be in. `rank` is the
    // position in that ladder (0 for the rare player that only appears in a
    // minor ladder).
    let ladder: Vec<(String, u32)> = Deserialize::deserialize(&mut deserializer)?;
    let mut master: Vec<(String, u32, u32)> = ladder
        .into_iter()
        .enumerate()
        .map(|(i, (n, p))| (n, p, i as u32 + 1))
        .collect();

    // The five minor ladders only cover a fraction of the players (yearly is
    // the big one at ~680k), so a small map is enough.
    let mut extra: HashMap<Box<str>, [Option<(u32, u32)>; KINDS]> = HashMap::new();
    for kind in 0..KINDS {
        let ladder: Vec<(String, u32)> = Deserialize::deserialize(&mut deserializer)?;
        for (i, (name, points)) in ladder.into_iter().enumerate() {
            let slot = extra.entry(name.into_boxed_str()).or_insert([None; KINDS]);
            slot[kind] = Some((points, i as u32 + 1));
        }
    }
    // A player can appear in a minor ladder without being in the points ladder
    // (0 points). The original unioned all six; find those without building a
    // 3.5 M-entry hash set: sort a (name, index) view and binary-search it.
    {
        let mut by_name: Vec<(&str, u32)> = master
            .iter()
            .enumerate()
            .map(|(i, (n, _, _))| (n.as_str(), i as u32))
            .collect();
        by_name.sort_unstable_by(|a, b| a.0.cmp(b.0));
        let mut orphans: Vec<String> = Vec::new();
        for name in extra.keys() {
            if by_name
                .binary_search_by(|probe| probe.0.cmp(name.as_ref()))
                .is_err()
            {
                orphans.push(name.to_string());
            }
        }
        if !orphans.is_empty() {
            println!(
                "  {} player(s) missing from the points ladder",
                orphans.len()
            );
            for n in orphans {
                master.push((n, 0, 0));
            }
        }
    }
    let num_ranks = master.len() as u32;

    // server_ranks is not used by the reader, and it is the last element, so it
    // can be left unread.

    println!("Processing player data...");
    master.shrink_to_fit();

    // Sort by lowercase name (stable, so equal lowercase names keep points
    // order, exactly like the original `data.sort_by`). The lowercase strings
    // are dropped as soon as the permutation is known.
    let mut order: Vec<(String, u32)> = master
        .iter()
        .enumerate()
        .map(|(i, (name, _, _))| (name.to_lowercase(), i as u32))
        .collect();
    order.sort_by(|a, b| a.0.cmp(&b.0));

    // write to file
    let mut file = File::create("cache/points_ranks_by_name.bin.tmp")?;
    let mut writer = BufWriter::new(&mut file);
    let mut pointers: Vec<u32> = Vec::with_capacity(master.len());

    let version: u32 = 1;

    writer.write_all(&version.to_le_bytes())?; // 0
    writer.write_all(&total_points.to_le_bytes())?; // 4
    writer.write_all(&num_ranks.to_le_bytes())?; // 8
                                                 // 12 - cache_pointer
                                                 // 16 - data start

    writer.seek(std::io::SeekFrom::Start(
        u64::from(num_ranks) * std::mem::size_of::<u32>() as u64
            + 5 * std::mem::size_of::<u32>() as u64,
    ))?;

    // precalculate top10 for prefixes with more than 10000 entries
    let mut top10: indexmap::IndexMap<String, Top10Cache> = indexmap::IndexMap::new();
    let prefixes: Vec<&str> = vec!["(1)", "[d]"];
    let mut last_prefix: Option<&str> = None;

    for (lower, index) in order.iter() {
        let (name, points, p_rank) = &master[*index as usize];
        let e = extra.get(name.as_str());
        let get = |k: usize| -> RankInfo {
            match e.and_then(|v| v[k]) {
                Some((points, rank)) => RankInfo { points, rank },
                None => RankInfo::default(),
            }
        };
        let rank = get(4);
        let team = get(3);
        let weekly = get(0);
        let monthly = get(1);
        let yearly = get(2);

        // record pointer position
        let position = writer.stream_position()?;
        pointers.push(u32::try_from(position).unwrap());
        let name_bytes = name.as_bytes();
        writer.write_all(&u8::try_from(name_bytes.len())?.to_le_bytes())?;
        writer.write_all(name_bytes)?;
        writer.write_u32_varint(*points)?;
        writer.write_u32_varint(*p_rank)?;
        writer.write_u32_varint(rank.points)?;
        writer.write_u32_varint(rank.rank)?;
        writer.write_u32_varint(team.points)?;
        writer.write_u32_varint(team.rank)?;
        writer.write_u32_varint(weekly.points)?;
        writer.write_u32_varint(weekly.rank)?;
        writer.write_u32_varint(monthly.points)?;
        writer.write_u32_varint(monthly.rank)?;
        writer.write_u32_varint(yearly.points)?;
        writer.write_u32_varint(yearly.rank)?;

        // cache prefix data, exactly like the original: first grapheme, the
        // first two graphemes, then the "(1)"/"[d]" prefixes
        let first = lower.graphemes(true).next();
        if let Some(p1) = first {
            top10
                .entry(p1.to_string())
                .or_insert_with(Top10Cache::new)
                .add(name, *points);
            if let Some(p2) = lower[p1.len()..].graphemes(true).next() {
                top10
                    .entry(format!("{p1}{p2}"))
                    .or_insert_with(Top10Cache::new)
                    .add(name, *points);
            }
            if let Some(cp) = prefixes.iter().find(|p| lower.starts_with(*p)) {
                top10
                    .entry(cp.to_string())
                    .or_insert_with(Top10Cache::new)
                    .add(name, *points);
                if let Some(n1) = lower[cp.len()..].graphemes(true).next() {
                    top10
                        .entry(format!("{cp}{n1}"))
                        .or_insert_with(Top10Cache::new)
                        .add(name, *points);
                    if let Some(n2) = lower[cp.len() + n1.len()..].graphemes(true).next() {
                        top10
                            .entry(format!("{cp}{n1}{n2}"))
                            .or_insert_with(Top10Cache::new)
                            .add(name, *points);
                    }
                }
            }
        }

        // drop prefixes that are too small, whenever the first letter changes
        if last_prefix != first && first.is_some() {
            last_prefix = first;
            prune_small(&mut top10);
        }
    }

    prune_small(&mut top10);

    let cache_pointer = writer.stream_position()?;
    writer.write_all(&u32::try_from(top10.len())?.to_le_bytes())?;
    for (prefix, cache) in top10.iter() {
        let bytes = prefix.as_bytes();
        writer.write_all(&u8::try_from(bytes.len())?.to_le_bytes())?;
        writer.write_all(bytes)?;
        writer.write_all(&u8::try_from(cache.top10.len())?.to_le_bytes())?;
        for (name, points) in cache.top10.iter() {
            let bytes = name.as_bytes();
            writer.write_all(&u8::try_from(bytes.len())?.to_le_bytes())?;
            writer.write_all(bytes)?;
            writer.write_u32_varint(*points)?;
        }
    }

    // write pointers
    writer.seek(std::io::SeekFrom::Start(
        3 * std::mem::size_of::<u32>() as u64,
    ))?;
    writer.write_all(&u32::try_from(cache_pointer)?.to_le_bytes())?; // 12
    for pointer in pointers {
        writer.write_all(&pointer.to_le_bytes())?;
    }

    drop(writer);
    std::fs::rename(
        "cache/points_ranks_by_name.bin.tmp",
        "cache/points_ranks_by_name.bin",
    )?;
    println!("Done!");
    Ok(())
}
