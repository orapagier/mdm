//! Queue windows: starting what may run now and parking what may not.

use super::*;

impl Engine {
    pub(super) fn reserve_queue_slot<'a>(
        &'a self,
        queue: &'a Queue,
    ) -> Result<Option<QueueSlot<'a>>> {
        let mut starting = self.starting_per_queue.lock().unwrap();
        let active = self.store.active_in_queue(&queue.name)?;
        let reserved = starting.get(&queue.name).copied().unwrap_or(0);
        if rules::free_slots(queue, active + reserved) == 0 {
            return Ok(None);
        }
        starting.insert(queue.name.clone(), reserved + 1);
        Ok(Some(QueueSlot {
            starting: &self.starting_per_queue,
            name: &queue.name,
        }))
    }

    /// Start or park downloads as scheduled windows open and close.
    pub(super) async fn run_scheduler(&self) -> Result<()> {
        for q in self.store.queues()? {
            let open = rules::queue_open_at(&q, local_minute_of_day(), local_weekday());

            if open {
                // Dispatch anything parked, up to the queue's own limit.
                let running = self.store.active_in_queue(&q.name)?;
                let slots = rules::free_slots(&q, running);
                if slots == 0 {
                    continue;
                }
                // Rows cooling down or still stopping must not block later jobs.
                let mut skipped = self.retry_after.lock().unwrap().len();
                skipped += self.fetch_jobs.lock().unwrap().len();
                skipped += self.ytdlp_jobs.lock().unwrap().len();
                let mut started = 0;
                for d in self.store.next_queued(&q.name, (slots + skipped) as i64)? {
                    if started == slots {
                        break;
                    }
                    // A failed attempt is holding this row back deliberately;
                    // dispatching it now would spend the retry inside the same
                    // outage that just consumed the last one.
                    if self
                        .retry_after
                        .lock()
                        .unwrap()
                        .get(&d.id)
                        .is_some_and(|t| *t > std::time::Instant::now())
                    {
                        continue;
                    }
                    if self.fetch_jobs.lock().unwrap().contains_key(&d.id)
                        || self.ytdlp_jobs.lock().unwrap().contains_key(&d.id)
                    {
                        // The fetcher's equivalent of holding a gid. Without
                        // this a row still winding down from a closed window
                        // would be dispatched a second time, and two sets of
                        // connections would write the same file.
                        continue;
                    }
                    let Some(_slot) = self.reserve_queue_slot(&q)? else {
                        break;
                    };
                    let job = job_from(&d);
                    if let Err(e) = self.dispatch(&d, &job).await {
                        log::error!("scheduled dispatch of #{} failed: {e:#}", d.id);
                        self.store
                            .set_status(d.id, Status::Failed, Some(&format!("{e:#}")))?;
                    } else {
                        started += 1;
                        self.scheduler_held.lock().unwrap().remove(&d.id);
                    }
                }
            } else {
                // Park anything running in this queue until the window reopens.
                for d in self.store.by_status(Status::Active)? {
                    if d.queue != q.name {
                        continue;
                    }
                    // A fetcher job has to actually be told, or the window
                    // closes on paper while sixteen connections carry on
                    // downloading through it.
                    if let Some(state) = self.fetch_jobs.lock().unwrap().get_mut(&d.id) {
                        if state.held_response {
                            // Pausing here would discard the only copy and
                            // queue a fresh request against an expired link.
                            continue;
                        }
                        state.stopped_by_us = true;
                        state.stop.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                    if let Some(state) = self.ytdlp_jobs.lock().unwrap().get_mut(&d.id) {
                        state.stopped_by_us = true;
                        let _ = state.child.start_kill();
                    }
                    self.store.set_status(d.id, Status::Queued, None)?;
                    self.scheduler_held.lock().unwrap().insert(d.id);
                }
            }
        }
        Ok(())
    }
}
