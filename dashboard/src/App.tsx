import { CalibrationPanel } from './components/CalibrationPanel.tsx';
import { HealthBar } from './components/HealthBar.tsx';
import { ReferenceSegmentPanel } from './components/ReferenceSegmentPanel.tsx';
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

      <div className="epoch-banner surface" title={data.epoch.reason}>
        <div className="epoch-banner-left">
          <span className="dot is-ok" />
          <span>
            <strong>干净样本主口径</strong>：ts ≥{' '}
            <span className="mono">{data.epoch.epochStartIso}</span>（hardening 部署{' '}
            <span className="mono">{data.epoch.deployCommit}</span>）
          </span>
        </div>
        <span className="epoch-banner-counts mono dim">
          干净 {data.epoch.cleanRoundCount}轮 / {data.epoch.cleanSignalCount}信
          {data.epoch.hasReferenceData
            ? ` · 分界前参考已隔离 (${data.epoch.referenceRoundCount}轮 / ${data.epoch.referenceSignalCount}信)`
            : ' · 分界前无旧数据'}
        </span>
      </div>

      <main className="mid-grid">
        <SignalsPanel
          signalsByTrack={data.signalsByTrack}
          slippageShadow={data.slippageShadow}
          fixedNotionalShadow={data.fixedNotionalShadow}
        />
        <CalibrationPanel calibration={data.calibration} />
      </main>

      <ReferenceSegmentPanel
        epoch={data.epoch}
        referenceSegment={data.referenceSegment}
      />

      <HealthBar health={data.health} lastUpdatedAt={lastUpdatedAt} />
    </div>
  );
}
