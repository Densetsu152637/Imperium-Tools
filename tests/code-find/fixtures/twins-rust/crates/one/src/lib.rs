mod diag;
pub mod open;
pub use diag::Code;
mod user;
mod inline {
    // Not diag.rs: `self` here is this inline module.
    use self::diag::Code;
}
