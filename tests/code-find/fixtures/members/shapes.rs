pub enum Shape { Round, Square { side: u32 } }
pub struct Grid { pub cell: u32 }
macro_rules! wrap { ($($item:item)*) => { $($item)* } }
wrap! {
    pub fn inside() { measure(Shape::Round); let hold = measure; }
}
pub fn measure(shape: Shape) {}
cfg_if! { if #[cfg(unix)] { pub struct Hidden; } }
wrap! { fn raw(value: *const Hidden) {} }
