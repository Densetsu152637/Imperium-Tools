pub trait Saver {
    fn save(&self, key: &str) -> bool;
}

pub struct Disk;
pub struct Memory<T>(T);

impl Saver for Disk {
    fn save(&self, key: &str) -> bool {
        check(key)
    }
}

impl<T: Clone> crate::store::Saver for Memory<T> {
    fn save(&self, _key: &str) -> bool {
        true
    }
}

impl Disk {
    pub fn check_all(&self) -> bool {
        self.save("all")
    }
}

pub fn check(key: &str) -> bool {
    !key.is_empty()
}
