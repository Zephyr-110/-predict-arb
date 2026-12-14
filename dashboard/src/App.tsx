import { CalibrationPanel } from './components/CalibrationPanel.tsx';
import { HealthBar } from './components/HealthBar.tsx';
import { SignalsPanel } from './components/SignalsPanel.tsx';
import { TopStatusBar } from './components/TopStatusBar.tsx';
import { POLL_INTERVAL_MS, useDashboardPolling } from './hooks/useDashboardPolling.ts';

export function App() {
  const { data, loading, refreshing, fetchError, lastUpdatedAt, pollCycleKey, refreshNow } =
    useDashboardPolling(POLL_INTERVAL_MS);

  if (loading && !data) {
    return (
      <div className="shell">
        <div className="loading-stage surface">
          <span className="loading-spinner" />
          <span className="mono">正在以只读模式读取 SQLite 状态…</span>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="shell">
        <div className="loading-stage surface">
          <span className="dot is-warn" />
          <span>无法连接看板只读接口（{fetchError ?? '网络异常'}）</span>
          <button type="button" className="retry-btn" onClick={refreshNow}>
            立即重试
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <TopStatusBar
        topBar={data.topBar}
        specVersion={data.health.specVersion}
        pollCycleKey={pollCycleKey}
        refreshing={refreshing}
        fetchError={fetchError}
        onRefresh={refreshNow}
      />

      {data.dbError && (
        <div className="notice-banner surface">
          <span className="dot is-warn" />
          <span className="mono">SQLite 只读提示: {data.dbError}</span>
        </div>
      )}

      <main className="mid-grid">
        <SignalsPanel
          signalsByTrack={data.signalsByTrack}
          slippageShadow={data.slippageShadow}
          fixedNotionalShadow={data.fixedNotionalShadow}
        />
        <CalibrationPanel calibration={data.calibration} />
      </main>

      <HealthBar health={data.health} lastUpdatedAt={lastUpdatedAt} />
    </div>
  );
}
