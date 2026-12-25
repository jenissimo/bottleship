//! The lock of StubLock (wwt/processors/stub-lock.ts) for native handlers.

use core::sync::atomic::{AtomicU32, Ordering};

use super::{u32_at, wait_for_lock, OFF_HC_STUB_LOCK_OWNER, OFF_HC_STUB_LOCK_PTR};

/// Tries before a processor gives way: the other one may have lost its host thread meanwhile.
const LOCK_PATIENCE: u32 = 4096;

/// Keeps the other guest processors out of what the host's native handlers and the guest's inline
/// stubs share: the heap slab, the kernel objects' mirrors. Its address is 0
/// on one processor, where no thread switch can split this code.
pub struct StubLock(Option<&'static AtomicU32>);

impl StubLock {
    pub unsafe fn take(page: u32) -> Self {
        let address = u32_at(page + OFF_HC_STUB_LOCK_PTR);
        if address == 0 {
            return Self(None);
        }
        let cell = &*(address as *const AtomicU32);
        let owner = u32_at(page + OFF_HC_STUB_LOCK_OWNER);
        // A guest stub that came here has taken it, and frees it.
        if cell.load(Ordering::Acquire) == owner {
            return Self(None);
        }
        let mut tries = 0;
        while let Err(other) = cell.compare_exchange(0, owner, Ordering::Acquire, Ordering::Relaxed) {
            tries += 1;
            if tries >= LOCK_PATIENCE {
                wait_for_lock(address, other);
            }
        }
        Self(Some(cell))
    }
}

impl Drop for StubLock {
    fn drop(&mut self) {
        if let Some(cell) = self.0 {
            cell.store(0, Ordering::Release);
        }
    }
}
