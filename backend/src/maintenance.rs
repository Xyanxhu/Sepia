use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::sync::watch;

#[derive(Clone, Default)]
pub struct Maintenance(Arc<Inner>);
struct Inner {
    activity: Mutex<ActivityState>,
    operation: AtomicBool,
    drain: watch::Sender<u64>,
}
impl Default for Inner {
    fn default() -> Self {
        Self {
            activity: Mutex::default(),
            operation: AtomicBool::default(),
            drain: watch::channel(0).0,
        }
    }
}
#[derive(Default)]
struct ActivityState {
    closed: bool,
    active: usize,
    finalization_failed: bool,
}

pub struct Activity {
    maintenance: Maintenance,
    pending_write: bool,
}
impl Activity {
    fn register(maintenance: &Maintenance, state: &mut ActivityState) -> Self {
        state.active += 1;
        Self {
            maintenance: maintenance.clone(),
            pending_write: false,
        }
    }

    pub(crate) fn finish_write(mut self) {
        self.pending_write = false;
    }
}
pub(crate) struct DrainWatch(watch::Receiver<u64>);
impl DrainWatch {
    pub(crate) fn interrupted(&self) -> bool {
        self.0.has_changed().unwrap_or(true)
    }

    // Only wrap disposable network/timer waits. Prefer an already available
    // terminal reply. Keep the original receiver unchanged across waits.
    pub(crate) async fn until<T>(drain: Option<&Self>, wait: impl Future<Output = T>) -> Option<T> {
        let Some(drain) = drain else {
            return Some(wait.await);
        };
        let mut signal = drain.0.clone();
        tokio::select! {
            biased;
            result = wait => Some(result),
            _ = signal.changed() => None,
        }
    }

    pub(crate) async fn interrupted_sleep(drain: Option<&Self>, delay: Duration) -> bool {
        Self::until(drain, tokio::time::sleep(delay))
            .await
            .is_none()
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        let mut state = self.maintenance.0.activity.lock().unwrap();
        // Publish a failed or abandoned fallback before the drain can see zero.
        if state.closed && self.pending_write {
            state.finalization_failed = true;
        }
        state.active -= 1;
    }
}
pub struct OperationGuard(Maintenance);
#[derive(Debug)]
pub struct OperationBusy;
impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.0.0.operation.store(false, Ordering::Release);
    }
}
pub struct FreezeGuard {
    maintenance: Maintenance,
    reopen: bool,
}
impl FreezeGuard {
    pub fn keep_closed(mut self) {
        self.reopen = false;
    }
}
impl Drop for FreezeGuard {
    fn drop(&mut self) {
        if self.reopen {
            self.maintenance.0.activity.lock().unwrap().closed = false;
        }
    }
}
impl Maintenance {
    pub fn try_operation(&self) -> Result<OperationGuard, OperationBusy> {
        self.0
            .operation
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| OperationGuard(self.clone()))
            .map_err(|_| OperationBusy)
    }
    pub fn try_activity(&self) -> Option<Activity> {
        let mut state = self.0.activity.lock().unwrap();
        if state.closed {
            return None;
        }
        Some(Activity::register(self, &mut state))
    }
    pub(crate) fn track_interruptible(&self) -> Option<(Activity, DrainWatch)> {
        let mut state = self.0.activity.lock().unwrap();
        if state.closed {
            return None;
        }
        Some((
            Activity::register(self, &mut state),
            DrainWatch(self.0.drain.subscribe()),
        ))
    }
    // Continuations already admitted before freeze keep the drain open until
    // their durable writes finish, including cancellation and completion hooks.
    pub fn track(&self) -> Activity {
        Activity::register(self, &mut self.0.activity.lock().unwrap())
    }
    // A last-chance write must confirm its outcome even if its task is dropped.
    pub(crate) fn track_finalization(&self) -> Activity {
        let mut activity = self.track();
        activity.pending_write = true;
        activity
    }
    pub fn is_closed(&self) -> bool {
        self.0.activity.lock().unwrap().closed
    }
    pub async fn enter(&self, limit: Duration) -> Result<FreezeGuard, String> {
        {
            let mut state = self.0.activity.lock().unwrap();
            if state.closed {
                return Err("database maintenance is already active".into());
            }
            state.closed = true;
            state.finalization_failed = false;
            let generation = self.0.drain.borrow().wrapping_add(1);
            self.0.drain.send_replace(generation);
        }
        let guard = FreezeGuard {
            maintenance: self.clone(),
            reopen: true,
        };
        let drain = async {
            loop {
                {
                    let state = self.0.activity.lock().unwrap();
                    if state.active == 0 {
                        break state.finalization_failed;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let failed = tokio::time::timeout(limit, drain).await.map_err(|_| {
            "active requests did not drain within the maintenance window".to_string()
        })?;
        if failed {
            return Err("request finalization failed within the maintenance window".into());
        }
        Ok(guard)
    }
}

pub async fn gate(
    axum::extract::State(state): axum::extract::State<crate::server::AppState>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let path = request.uri().path();
    // Static shell, health and capability status survive session/database changes.
    // Authenticated database controls acquire their own exclusive operation.
    let exempt = path == "/api/v1/database"
        || path == "/api/v1/database/prepare"
        || path == "/api/v1/database/test"
        || path.starts_with("/api/v1/database-transition/")
        || path.starts_with("/api/v1/backups/import/")
        || path.starts_with("/api/v1/backups/restore/")
        || path == "/api/v1/version"
        || path == "/api/v1/events"
        || (!path.starts_with("/api/")
            && !path.starts_with("/v1/")
            && !path.starts_with("/v1beta/")
            && !path.starts_with("/suno/")
            && path != "/mcp");
    // Idle MCP transports do not own work; dispatch tracks session-owned tools.
    if path == "/mcp" && !state.maintenance().is_closed() {
        return next.run(request).await;
    }
    if exempt {
        return next.run(request).await;
    }
    let Some(activity) = state.maintenance().try_activity() else {
        let status = axum::http::StatusCode::SERVICE_UNAVAILABLE;
        let message = "database maintenance in progress";
        let mut response = if path == "/api/v1/site/sync" {
            crate::admin::coded_error(status, "maintenance_busy", message)
        } else {
            crate::server::error(status, message)
        };
        response
            .headers_mut()
            .insert(axum::http::header::RETRY_AFTER, "5".parse().unwrap());
        return response;
    };
    let response = next.run(request).await;
    let (parts, body) = response.into_parts();
    use futures_util::StreamExt;
    let mut stream = body.into_data_stream();
    let stream = async_stream::stream! {
        let _activity = activity;
        while let Some(chunk) = stream.next().await { yield chunk; }
    };
    axum::response::Response::from_parts(parts, axum::body::Body::from_stream(stream))
}

pub async fn restart_current(state: &crate::server::AppState) -> Result<(), String> {
    let binary = std::env::current_exe().map_err(|_| "current executable unavailable")?;
    state.tunnels.pause().await;
    state.proxies.set_ready(Default::default());
    let result = crate::self_update::restart_process(
        &binary,
        &state.frontend_directory,
        &state.data_directory,
    );
    // exec/spawn only return on error; the supervisor may resume after rollback.
    result.map_err(|_| "gateway restart failed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn freeze_generation_is_not_lost() {
        let gate = Maintenance::default();
        let (activity, old) = gate.track_interruptible().unwrap();
        assert!(!old.interrupted());
        assert!(gate.enter(Duration::from_millis(20)).await.is_err());
        assert!(!gate.is_closed());
        // The first wait can start after a short freeze has already rolled back.
        let mut pending = Box::pin(DrainWatch::until(Some(&old), std::future::pending::<()>()));
        assert_eq!(
            futures_util::poll!(&mut pending),
            std::task::Poll::Ready(None)
        );
        assert!(old.interrupted());
        assert_eq!(
            DrainWatch::until(Some(&old), std::future::ready(1)).await,
            Some(1)
        );
        let (current, new) = gate.track_interruptible().unwrap();
        assert!(!new.interrupted());
        drop(activity);
        let mut interval = Box::pin(DrainWatch::interrupted_sleep(
            Some(&new),
            Duration::from_secs(60),
        ));
        assert!(futures_util::poll!(&mut interval).is_pending());
        let mut entering = Box::pin(gate.enter(Duration::from_secs(1)));
        assert!(futures_util::poll!(&mut entering).is_pending());
        assert!(gate.track_interruptible().is_none());
        assert_eq!(
            futures_util::poll!(&mut interval),
            std::task::Poll::Ready(true)
        );
        assert!(new.interrupted());
        drop(current);
        let freeze = entering.await.unwrap();
        drop(freeze);
        assert!(!gate.track_interruptible().unwrap().1.interrupted());
    }

    #[tokio::test]
    async fn failed_finalization_only_invalidates_the_current_drain() {
        let gate = Maintenance::default();
        let worker = gate.track();
        let mut entering = Box::pin(gate.enter(Duration::from_secs(1)));
        assert!(futures_util::poll!(&mut entering).is_pending());
        drop(gate.track_finalization());
        gate.track_finalization().finish_write();
        assert!(futures_util::poll!(&mut entering).is_pending());
        drop(worker);
        assert!(entering.await.is_err());
        assert!(gate.try_activity().is_some());

        let write = gate.track_finalization();
        let mut entering = Box::pin(gate.enter(Duration::from_secs(1)));
        assert!(futures_util::poll!(&mut entering).is_pending());
        write.finish_write();
        assert!(entering.await.is_ok());
    }

    #[tokio::test]
    async fn dropping_interruptible_task_releases_activity() {
        let gate = Maintenance::default();
        let (activity, watch) = gate.track_interruptible().unwrap();
        let task = tokio::spawn(async move {
            let _activity = activity;
            DrainWatch::until(Some(&watch), std::future::pending::<()>()).await
        });
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(gate.enter(Duration::from_secs(1)).await.is_ok());
    }

    #[tokio::test]
    async fn drain_keeps_existing_activity_and_reopens_after_timeout() {
        let gate = Maintenance::default();
        let active = gate.try_activity().unwrap();
        assert!(gate.enter(Duration::from_millis(20)).await.is_err());
        assert!(!gate.is_closed());
        drop(active);
        let freeze = gate.enter(Duration::from_millis(20)).await.unwrap();
        assert!(gate.try_activity().is_none());
        drop(freeze);
        assert!(gate.try_activity().is_some());
    }
    #[tokio::test]
    async fn cancelled_drain_reopens_and_operations_are_exclusive() {
        let gate = Maintenance::default();
        let op = gate.try_operation().unwrap();
        assert!(gate.try_operation().is_err());
        drop(op);
        assert!(gate.try_operation().is_ok());
        let _active = gate.track();
        let mut future = Box::pin(gate.enter(Duration::from_secs(60)));
        assert!(futures_util::poll!(&mut future).is_pending());
        assert!(gate.is_closed());
        drop(future);
        assert!(!gate.is_closed());
    }
}
