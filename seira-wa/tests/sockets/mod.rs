//! Finds the listening sockets of a process through `/proc`.

use std::collections::HashSet;
use std::fs;

/// The TCP and Unix sockets on which the process waits for a connection.
pub fn listening(pid: u32) -> Vec<String> {
    let open: HashSet<String> = fs::read_dir(format!("/proc/{pid}/fd"))
        .unwrap()
        .filter_map(|entry| fs::read_link(entry.ok()?.path()).ok())
        .filter_map(|target| {
            let inode = target.to_str()?.strip_prefix("socket:[")?;
            Some(inode.strip_suffix(']')?.to_owned())
        })
        .collect();
    // The table, the column of the state, the state "listening" and the column of the inode.
    [
        ("tcp", 3, "0A", 9),
        ("tcp6", 3, "0A", 9),
        ("unix", 3, "00010000", 6),
    ]
    .into_iter()
    .flat_map(|(table, state, listens, inode)| {
        // A computer without IPv6 has no `tcp6`.
        let sockets = fs::read_to_string(format!("/proc/{pid}/net/{table}")).unwrap_or_default();
        let sockets = sockets.lines().skip(1).filter_map(|line| {
            let columns: Vec<&str> = line.split_whitespace().collect();
            let mine = *columns.get(state)? == listens && open.contains(*columns.get(inode)?);
            mine.then(|| format!("{table}: {line}"))
        });
        sockets.collect::<Vec<_>>()
    })
    .collect()
}
