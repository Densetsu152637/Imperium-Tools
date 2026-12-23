use crate::store::{Disk, Saver};

pub fn run() -> bool {
    let disk = Disk;
    disk.save("a") && crate::store::check("b")
}

fn filtered(keys: &[&str]) -> usize {
    // check is also a word in this comment
    keys.iter().copied().filter(|k| crate::store::check(k)).count()
}
