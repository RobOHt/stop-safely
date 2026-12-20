import { useEffect, useMemo, useRef, useState } from 'react';
import { simulate } from '../../../src/core/simulate';
import type { Scenario, SimResult } from '../../../src/core/types';
import { SCENARIOS, getScenarioById } from '../../../src/scenarios/catalog';
import {
  GROUP_ORDER,
  formatFaultLabel,
  formatOutcome,
  groupLabel,
  outcomeTone,
} from '../format';
import { type LabViewMode, buildHash, navigateHash } from '../router';
import { ConversationCard } from './ConversationCard';
import { CustomFaultBuilder } from './CustomFaultBuilder';
import { InvariantsStrip, SplitInvariantsComparison } from './InvariantsStrip';
import { SystemCards } from './SystemCards';
import { TimelinePanel } from './TimelinePanel';

interface LabViewProps {
  initialScenarioId: string | null;
  initialMode: LabViewMode | null;
  initialSeed: number | null;
}

const QUICK_PICKS: { id: string; label: string }[] = [
  { id: 'clean-cancel', label: 'Clean cancel' },
  { id: 'shopify-refuses', label: 'Shopify refuses' },
  { id: 'refund-failed-repaired', label: 'Refund fails then repairs' },
  { id: 'packed-just-now', label: 'Packed mid request' },
  { id: 'asks-twice', label: 'Asks twice' },
  { id: 'warehouse-partial', label: 'Warehouse partial' },
];

export function LabView({ initialScenarioId, initialMode, initialSeed }: LabViewProps) {
  const [sidebarTab, setSidebarTab] = useState<'scenarios' | 'custom'>('scenarios');
  const [activeScenario, setActiveScenario] = useState<Scenario>(() => {
    return (initialScenarioId && getScenarioById(initialScenarioId)) || SCENARIOS[0]!;
  });
  const [mode, setMode] = useState<LabViewMode>(initialMode ?? 'safe');
  const [seed, setSeed] = useState<number>(initialSeed ?? 1);
  const [playbackMode, setPlaybackMode] = useState<'instant' | 'play'>('instant');

  const [safeResult, setSafeResult] = useState<SimResult | null>(null);
  const [baselineResult, setBaselineResult] = useState<SimResult | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  // Playback state for single-mode stepping
  const [visibleEvents, setVisibleEvents] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const runCounterRef = useRef(0);

  // Sync external hash param changes (e.g. clicking a scenario row on #/report)
  useEffect(() => {
    if (initialScenarioId) {
      const found = getScenarioById(initialScenarioId);
      if (found && found.id !== activeScenario.id) {
        setActiveScenario(found);
        setSidebarTab('scenarios');
      }
    }
    if (initialMode && initialMode !== mode) {
      setMode(initialMode);
    }
    if (initialSeed && initialSeed !== seed) {
      setSeed(initialSeed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialScenarioId, initialMode, initialSeed]);

  // Run simulations whenever scenario, mode, or seed changes
  useEffect(() => {
    const runToken = ++runCounterRef.current;
    let cancelled = false;

    async function run() {
      try {
        setSimError(null);
        if (mode === 'split') {
          const [safeRes, baseRes] = await Promise.all([
            simulate(activeScenario, { mode: 'safe', seed }),
            simulate(activeScenario, { mode: 'baseline', seed }),
          ]);
          if (cancelled || runToken !== runCounterRef.current) return;
          setSafeResult(safeRes);
          setBaselineResult(baseRes);
        } else if (mode === 'safe') {
          const safeRes = await simulate(activeScenario, { mode: 'safe', seed });
          if (cancelled || runToken !== runCounterRef.current) return;
          setSafeResult(safeRes);
          setBaselineResult(null);
        } else {
          const baseRes = await simulate(activeScenario, { mode: 'baseline', seed });
          if (cancelled || runToken !== runCounterRef.current) return;
          setBaselineResult(baseRes);
          setSafeResult(null);
        }
      } catch (err) {
        if (cancelled || runToken !== runCounterRef.current) return;
        setSimError(err instanceof Error ? err.message : String(err));
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [activeScenario, mode, seed]);

  const singleResult = mode === 'safe' ? safeResult : mode === 'baseline' ? baselineResult : null;
  const totalSingleEvents = singleResult?.trace.events.length ?? 0;

  // Reset playback cursor when switching scenario, mode, seed, or playback toggle
  useEffect(() => {
    if (playbackMode === 'instant') {
      setIsPlaying(false);
      setVisibleEvents(totalSingleEvents);
    } else {
      setVisibleEvents(totalSingleEvents > 0 ? 1 : 0);
      setIsPlaying(totalSingleEvents > 1);
    }
  }, [activeScenario.id, activeScenario, mode, seed, playbackMode, totalSingleEvents]);

  // Playback timer
  useEffect(() => {
    if (playbackMode !== 'play' || !isPlaying || !singleResult) return;
    if (visibleEvents >= singleResult.trace.events.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setVisibleEvents((prev) => Math.min(prev + 1, singleResult.trace.events.length));
    }, 320);
    return () => window.clearTimeout(timer);
  }, [playbackMode, isPlaying, visibleEvents, singleResult]);

  const groupedScenarios = useMemo(() => {
    return GROUP_ORDER.map((group) => ({
      group,
      label: groupLabel(group),
      items: SCENARIOS.filter((s) => s.group === group),
    })).filter((g) => g.items.length > 0);
  }, []);

  const selectNamedScenario = (scenario: Scenario) => {
    setActiveScenario(scenario);
    navigateHash(buildHash('lab', { scenario: scenario.id, mode, seed }));
  };

  const selectMode = (nextMode: LabViewMode) => {
    setMode(nextMode);
    if (activeScenario.id !== 'custom-plan') {
      navigateHash(buildHash('lab', { scenario: activeScenario.id, mode: nextMode, seed }));
    }
  };

  const handleSeedChange = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 999999) {
      setSeed(parsed);
    }
  };

  const handleRunCustom = (customScenario: Scenario) => {
    setActiveScenario(customScenario);
  };

  // Count how many respond events are visible during Play steps mode
  const singleVisibleResponseCount = useMemo(() => {
    if (!singleResult) return 0;
    if (playbackMode === 'instant') return singleResult.trace.responses.length;
    const shown = singleResult.trace.events.slice(0, visibleEvents);
    return shown.filter((e) => e.type === 'respond').length;
  }, [singleResult, playbackMode, visibleEvents]);

  const singlePlaybackDone =
    playbackMode === 'instant' || (singleResult !== null && visibleEvents >= totalSingleEvents);

  return (
    <div>
      {/* Compact Toolbar */}
      <div className="lab-toolbar" role="region" aria-label="Simulation controls">
        <div className="toolbar-controls">
          <div className="segmented" role="group" aria-label="Execution mode">
            <button
              type="button"
              className={`segmented-btn${mode === 'safe' ? ' active' : ''}`}
              onClick={() => selectMode('safe')}
              data-testid="mode-safe"
            >
              Stop Safely
            </button>
            <button
              type="button"
              className={`segmented-btn${mode === 'baseline' ? ' active' : ''}`}
              onClick={() => selectMode('baseline')}
              data-testid="mode-baseline"
            >
              Plain two step action
            </button>
            <button
              type="button"
              className={`segmented-btn${mode === 'split' ? ' active' : ''}`}
              onClick={() => selectMode('split')}
              data-testid="mode-split"
            >
              Side by side
            </button>
          </div>

          <div className="segmented" role="group" aria-label="Playback mode">
            <button
              type="button"
              className={`segmented-btn${playbackMode === 'instant' ? ' active' : ''}`}
              onClick={() => setPlaybackMode('instant')}
            >
              Instant
            </button>
            <button
              type="button"
              className={`segmented-btn${playbackMode === 'play' ? ' active' : ''}`}
              onClick={() => setPlaybackMode('play')}
            >
              Play steps
            </button>
          </div>

          <label className="seed-control">
            <span>Seed</span>
            <input
              type="number"
              min={1}
              max={999999}
              className="seed-input"
              value={seed}
              onChange={(e) => handleSeedChange(e.target.value)}
              aria-label="Simulation seed"
            />
          </label>
        </div>

        <div className="quick-picks" aria-label="Quick scenario picks">
          <span className="quick-picks-label">Quick picks:</span>
          {QUICK_PICKS.map((pick) => {
            const scenario = getScenarioById(pick.id);
            if (!scenario) return null;
            return (
              <button
                key={pick.id}
                type="button"
                className={`pill-btn${activeScenario.id === pick.id ? ' active' : ''}`}
                onClick={() => {
                  setSidebarTab('scenarios');
                  selectNamedScenario(scenario);
                }}
              >
                {pick.label}
              </button>
            );
          })}
        </div>
      </div>

      {simError && (
        <div className="card" style={{ marginBottom: 12, padding: 12, color: 'var(--fail-ink)' }}>
          Simulation error: {simError}
        </div>
      )}

      {/* Main Workspace */}
      <div className={`lab-grid${mode === 'split' ? ' split-layout' : ''}`}>
        {/* Left Sidebar */}
        <aside className="card sidebar-card" aria-label="Scenarios and custom faults">
          <div className="sidebar-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'scenarios'}
              className={`sidebar-tab${sidebarTab === 'scenarios' ? ' active' : ''}`}
              onClick={() => setSidebarTab('scenarios')}
              data-testid="tab-scenarios"
            >
              Scenarios ({SCENARIOS.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'custom'}
              className={`sidebar-tab${sidebarTab === 'custom' ? ' active' : ''}`}
              onClick={() => setSidebarTab('custom')}
              data-testid="tab-custom"
            >
              Break any step
            </button>
          </div>

          {sidebarTab === 'scenarios' ? (
            <div className="scenario-list-scroll">
              {groupedScenarios.map((group) => (
                <div key={group.group} className="scenario-group">
                  <div className="scenario-group-heading">{group.label}</div>
                  {group.items.map((scenario) => (
                    <button
                      key={scenario.id}
                      type="button"
                      className={`scenario-item${activeScenario.id === scenario.id ? ' active' : ''}`}
                      onClick={() => selectNamedScenario(scenario)}
                      data-testid={`scenario-item-${scenario.id}`}
                    >
                      <div className="scenario-item-title">{scenario.title}</div>
                      <div className="scenario-item-summary">{scenario.summary}</div>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <CustomFaultBuilder onRunCustom={handleRunCustom} />
          )}
        </aside>

        {/* Single Mode (Stop Safely OR Plain two step action) */}
        {mode !== 'split' && singleResult && (
          <>
            <div className="centre-col">
              <div className="scenario-banner">
                <div>
                  <h1 className="scenario-banner-title" data-testid="active-scenario-title">
                    {activeScenario.title}
                  </h1>
                  <p className="scenario-banner-summary">{activeScenario.summary}</p>
                  {activeScenario.faults.length > 0 && (
                    <div className="fault-pills">
                      {activeScenario.faults.map((f, idx) => (
                        <span key={`${f.target ?? 'action'}-${f.kind}-${idx}`} className="badge badge-fail mono">
                          {f.target ?? 'action'}: {f.kind}
                          {f.times && f.times > 1 ? ` x${f.times}` : ''}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <span className="badge badge-neutral">
                    {mode === 'safe' ? 'Stop Safely' : 'Plain two step action'}
                  </span>
                  <span className="card-subtitle mono">Run {singleResult.trace.runId}</span>
                </div>
              </div>

              <ConversationCard
                result={singleResult}
                visibleResponseCount={singleVisibleResponseCount}
              />

              <TimelinePanel
                result={singleResult}
                playbackMode={playbackMode}
                visibleEventCount={visibleEvents}
                isPlaying={isPlaying}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onStep={() => {
                  setIsPlaying(false);
                  setVisibleEvents((v) => Math.min(v + 1, totalSingleEvents));
                }}
                onReset={() => {
                  setIsPlaying(false);
                  setVisibleEvents(1);
                }}
              />
            </div>

            <SystemCards result={singleResult} showAfter={singlePlaybackDone} />
          </>
        )}

        {/* Split Mode (Side by side) */}
        {mode === 'split' && safeResult && baselineResult && (
          <div className="centre-col">
            <div className="scenario-banner">
              <div>
                <h1 className="scenario-banner-title" data-testid="active-scenario-title">
                  {activeScenario.title}
                </h1>
                <p className="scenario-banner-summary">{activeScenario.summary}</p>
                {activeScenario.faults.length > 0 && (
                  <div className="fault-pills">
                    {activeScenario.faults.map((f, idx) => (
                      <span
                        key={`${f.target ?? 'action'}-${f.kind}-${idx}`}
                        className="badge badge-fail mono"
                        title={formatFaultLabel(f.kind)}
                      >
                        {f.target ?? 'action'}: {f.kind}
                        {f.times && f.times > 1 ? ` x${f.times}` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <span className="badge badge-accent">Side by side comparison</span>
            </div>

            <div className="split-columns" data-testid="split-view">
              {/* Stop Safely Column */}
              <div className="split-pane" data-testid="split-pane-safe">
                <div className="split-pane-header safe-pane">
                  <div>
                    <h2 className="split-pane-title">Stop Safely</h2>
                    <div className="card-subtitle">
                      Journaled saga with holds, job polling, and repair refunds
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <span className={`badge badge-${outcomeTone(safeResult.trace.final.outcome)}`}>
                      {formatOutcome(safeResult.trace.final.outcome)}
                    </span>
                    <span className="badge badge-pass mono">
                      {safeResult.invariants.filter((i) => i.ok).length}/{safeResult.invariants.length} pass
                    </span>
                  </div>
                </div>

                <ConversationCard result={safeResult} compact />
                <SystemCards result={safeResult} showAfter />
                <TimelinePanel
                  result={safeResult}
                  playbackMode="instant"
                  visibleEventCount={safeResult.trace.events.length}
                  isPlaying={false}
                  onPlay={() => {}}
                  onPause={() => {}}
                  onStep={() => {}}
                  onReset={() => {}}
                  compact
                />
              </div>

              {/* Plain two step action Column */}
              <div className="split-pane" data-testid="split-pane-baseline">
                <div className="split-pane-header baseline-pane">
                  <div>
                    <h2 className="split-pane-title">Plain two step action</h2>
                    <div className="card-subtitle">
                      Two HTTP request steps top to bottom, no retries or holds
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    <span className={`badge badge-${outcomeTone(baselineResult.trace.final.outcome)}`}>
                      {formatOutcome(baselineResult.trace.final.outcome)}
                    </span>
                    <span
                      className={`badge ${
                        baselineResult.invariants.every((i) => i.ok) ? 'badge-pass' : 'badge-fail'
                      } mono`}
                    >
                      {baselineResult.invariants.filter((i) => i.ok).length}/
                      {baselineResult.invariants.length} pass
                    </span>
                  </div>
                </div>

                <ConversationCard result={baselineResult} compact />
                <SystemCards result={baselineResult} showAfter />
                <TimelinePanel
                  result={baselineResult}
                  playbackMode="instant"
                  visibleEventCount={baselineResult.trace.events.length}
                  isPlaying={false}
                  onPlay={() => {}}
                  onPause={() => {}}
                  onStep={() => {}}
                  onReset={() => {}}
                  compact
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Invariants Strip */}
      {mode !== 'split' && singleResult && (
        <InvariantsStrip
          invariants={singleResult.invariants}
          label={mode === 'safe' ? 'Stop Safely' : 'Plain two step action'}
        />
      )}

      {mode === 'split' && safeResult && baselineResult && (
        <SplitInvariantsComparison
          safeInvariants={safeResult.invariants}
          baselineInvariants={baselineResult.invariants}
        />
      )}
    </div>
  );
}
