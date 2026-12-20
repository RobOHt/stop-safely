import { useState } from 'react';
import {
  CALL_TARGETS,
  type CallTarget,
  type FaultKind,
  type FaultSpec,
  type Scenario,
} from '../../../src/core/types';
import { buildCustomScenario } from '../../../src/scenarios/catalog';
import { APPLICABLE_FAULTS } from '../../../src/scenarios/matrix';
import { formatFaultLabel } from '../format';

interface CustomFaultBuilderProps {
  onRunCustom: (scenario: Scenario) => void;
}

type BuilderTarget = CallTarget | '__action__';

interface FaultDraft {
  id: number;
  target: BuilderTarget;
  kind: FaultKind;
  times: number;
}

function getFaultsForTarget(target: BuilderTarget): readonly FaultKind[] {
  if (target === '__action__') {
    return ['duplicate_call'];
  }
  return APPLICABLE_FAULTS[target];
}

export function CustomFaultBuilder({ onRunCustom }: CustomFaultBuilderProps) {
  const [rows, setRows] = useState<FaultDraft[]>([
    { id: 1, target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 },
  ]);
  const [nextId, setNextId] = useState(2);
  const [twoShipments, setTwoShipments] = useState(false);
  const [gateway, setGateway] = useState<'shopify_payments' | 'paypal'>('shopify_payments');

  const updateRowTarget = (id: number, newTarget: BuilderTarget) => {
    const allowed = getFaultsForTarget(newTarget);
    setRows((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        const kind = allowed.includes(row.kind) ? row.kind : allowed[0]!;
        return { ...row, target: newTarget, kind };
      }),
    );
  };

  const updateRowKind = (id: number, kind: FaultKind) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, kind } : row)));
  };

  const updateRowTimes = (id: number, times: number) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, times } : row)));
  };

  const addRow = () => {
    setRows((prev) => [
      ...prev,
      { id: nextId, target: 'warehouse.cancel', kind: 'error_before_effect', times: 1 },
    ]);
    setNextId((n) => n + 1);
  };

  const removeRow = (id: number) => {
    setRows((prev) => prev.filter((row) => row.id !== id));
  };

  const runPlan = () => {
    const faults: FaultSpec[] = rows.map((r) => ({
      target: r.target === '__action__' ? null : r.target,
      kind: r.kind,
      times: r.target === '__action__' ? 1 : r.times,
    }));

    const faultSummary =
      faults.length === 0
        ? 'No injected faults.'
        : faults
            .map((f) => `${f.target ?? 'action'}: ${f.kind}${f.times && f.times > 1 ? ` x${f.times}` : ''}`)
            .join(', ');

    const custom = buildCustomScenario(faults, {
      twoShipments,
      gateway,
      id: 'custom-plan',
      title: 'Custom fault plan',
      summary: `Injects ${faultSummary} on an order with ${twoShipments ? 'two shipments' : 'one shipment'}.`,
    });
    onRunCustom(custom);
  };

  return (
    <div className="custom-builder" data-testid="custom-fault-builder">
      <p className="builder-help">
        Choose any external API call and inject a fault to verify how both actions handle the
        failure.
      </p>

      <div className="builder-option-row">
        <span className="builder-label">Warehouse shipments</span>
        <div className="segmented" role="group" aria-label="Shipment count">
          <button
            type="button"
            className={`segmented-btn${!twoShipments ? ' active' : ''}`}
            onClick={() => setTwoShipments(false)}
          >
            1 shipment
          </button>
          <button
            type="button"
            className={`segmented-btn${twoShipments ? ' active' : ''}`}
            onClick={() => setTwoShipments(true)}
          >
            2 shipments
          </button>
        </div>
      </div>

      <div className="builder-option-row">
        <label className="builder-label" htmlFor="custom-gateway-select">
          Payment gateway
        </label>
        <select
          id="custom-gateway-select"
          className="field-select"
          value={gateway}
          onChange={(e) => setGateway(e.target.value as 'shopify_payments' | 'paypal')}
        >
          <option value="shopify_payments">shopify_payments (instant refund)</option>
          <option value="paypal">paypal (pending refund)</option>
        </select>
      </div>

      {rows.map((row, idx) => {
        const availableFaults = getFaultsForTarget(row.target);
        return (
          <div key={row.id} className="fault-row-card" data-testid={`fault-row-${idx}`}>
            <div className="fault-row-top">
              <span>Fault {idx + 1}</span>
              <button
                type="button"
                className="btn-ghost-danger"
                onClick={() => removeRow(row.id)}
              >
                Remove
              </button>
            </div>

            <select
              aria-label={`Target for fault ${idx + 1}`}
              className="field-select mono"
              value={row.target}
              onChange={(e) => updateRowTarget(row.id, e.target.value as BuilderTarget)}
            >
              <option value="__action__">Action (duplicate_call)</option>
              {CALL_TARGETS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>

            <div className="fault-row-bottom">
              <select
                aria-label={`Fault kind for fault ${idx + 1}`}
                className="field-select"
                value={row.kind}
                onChange={(e) => updateRowKind(row.id, e.target.value as FaultKind)}
              >
                {availableFaults.map((fk) => (
                  <option key={fk} value={fk}>
                    {formatFaultLabel(fk)}
                  </option>
                ))}
              </select>

              <select
                aria-label={`Times for fault ${idx + 1}`}
                className="field-select mono"
                value={row.times}
                disabled={row.target === '__action__'}
                onChange={(e) => updateRowTimes(row.id, Number(e.target.value))}
              >
                <option value={1}>1x</option>
                <option value={2}>2x</option>
                <option value={3}>3x</option>
              </select>
            </div>
          </div>
        );
      })}

      <div style={{ display: 'flex', gap: 6 }}>
        <button type="button" className="btn" onClick={addRow} style={{ flex: 1 }}>
          Add fault
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={runPlan}
          style={{ flex: 1 }}
          data-testid="run-custom-plan-btn"
        >
          Run custom plan
        </button>
      </div>
    </div>
  );
}
