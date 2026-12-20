import { expect, test } from '@playwright/test';

test.describe('Stop Safely web lab', () => {
  test('loads lab home with zero console or page errors and all 8 invariants passing', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('/#/');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Clean cancel and refund');
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');

    const passingInvariants = page.locator('[data-testid^="invariant-"][data-ok="true"]');
    await expect(passingInvariants).toHaveCount(8);

    await expect(page.getByTestId('shopper-reply-safe')).toContainText('#1042');
    await expect(page.getByTestId('internal-note-safe')).toContainText('Order #1042');

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('switches named scenarios and updates conversation, system cards, and internal notes', async ({
    page,
  }) => {
    await page.goto('/#/');

    // 1. Shopify refuses due to pending authorization
    await page.getByTestId('scenario-item-shopify-refuses').click();
    await expect(page.getByTestId('active-scenario-title')).toHaveText(
      'Shopify refuses due to pending authorization',
    );
    await expect(page.getByTestId('outcome-badge-safe')).toHaveText('Handed over');
    await expect(page.getByTestId('shopper-reply-safe')).toContainText('paused your order #1042');
    await expect(page.getByTestId('internal-note-safe')).toContainText('Where things stand now');
    await expect(page.getByTestId('internal-note-safe')).toContainText('Do not');
    await expect(page.getByTestId('systems-col-safe')).toContainText('OnHold');
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');

    // 2. Refund fails then repairs
    await page.getByTestId('scenario-item-refund-failed-repaired').click();
    await expect(page.getByTestId('active-scenario-title')).toHaveText(
      'Initial refund fails and is repaired',
    );
    await expect(page.getByTestId('outcome-badge-safe')).toHaveText('Cancelled and refunded');
    await expect(page.getByTestId('systems-col-safe')).toContainText('SUCCESS');
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');

    // 3. Duplicate concurrent request
    await page.getByTestId('scenario-item-asks-twice').click();
    await expect(page.getByTestId('active-scenario-title')).toHaveText(
      'Duplicate concurrent request for same order',
    );
    await expect(page.getByTestId('outcome-badge-safe')).toHaveText('Cancelled and refunded');
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');
  });

  test('switches to Plain two step action and Side by side mode showing safe pass vs baseline failures', async ({
    page,
  }) => {
    await page.goto('/#/');

    await page.getByTestId('scenario-item-refund-failed-repaired').click();
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');

    // Plain two step action mode
    await page.getByTestId('mode-baseline').click();
    await expect(page.getByTestId('invariants-summary-badge')).not.toHaveText('8/8 pass');

    // Side by side mode
    await page.getByTestId('mode-split').click();
    await expect(page.getByTestId('split-view')).toBeVisible();
    await expect(page.getByTestId('split-pane-safe')).toContainText('Stop Safely');
    await expect(page.getByTestId('split-pane-baseline')).toContainText('Plain two step action');
    await expect(page.getByTestId('split-safe-score')).toHaveText('Stop Safely: 8/8');
    await expect(page.getByTestId('split-baseline-score')).not.toContainText('8/8');
  });

  test('expands an HTTP call in the timeline to inspect wire details', async ({ page }) => {
    await page.goto('/#/');

    const firstCall = page.locator('[data-testid^="call-row-"]').first();
    await expect(firstCall).toBeVisible();
    await firstCall.click();

    const firstInspector = page.locator('[data-testid^="call-inspector-"]').first();
    await expect(firstInspector).toBeVisible();
    await expect(firstInspector).toContainText('Request body (redacted)');
    await expect(firstInspector).toContainText('Response body');
    await expect(firstInspector).toContainText('Effect Applied');
  });

  test('runs a custom fault plan using Break any step with all 8 invariants passing in safe mode', async ({
    page,
  }) => {
    await page.goto('/#/');

    await page.getByTestId('tab-custom').click();
    await expect(page.getByTestId('custom-fault-builder')).toBeVisible();

    await page.getByRole('button', { name: '2 shipments' }).click();
    await page.getByRole('button', { name: 'Add fault' }).click();
    await expect(page.getByTestId('fault-row-1')).toBeVisible();

    await page.getByTestId('run-custom-plan-btn').click();
    await expect(page.getByTestId('active-scenario-title')).toHaveText('Custom fault plan');
    await expect(page.getByTestId('invariants-summary-badge')).toHaveText('8/8 pass');
  });

  test('loads #/report with zero safe failures and jumps back to lab on scenario row click', async ({
    page,
  }) => {
    await page.goto('/#/report');

    await expect(page.getByTestId('report-view')).toBeVisible();
    await expect(page.getByTestId('metric-scenarios')).toContainText('22');
    await expect(page.getByTestId('metric-scenarios')).toContainText('Stop Safely: 0 failures');
    await expect(page.getByTestId('metric-matrix')).toContainText('168 runs');
    await expect(page.getByTestId('metric-matrix')).toContainText('Stop Safely: 0 failures');
    await expect(page.getByTestId('metric-fuzz')).toContainText('5,000 runs');
    await expect(page.getByTestId('metric-fuzz')).toContainText('Stop Safely: 0 failures');
    await expect(page.getByTestId('metric-schema')).toContainText('4/4 valid');

    await page.getByTestId('report-scenario-row-shopify-refuses').click();
    await expect(page.getByTestId('split-view')).toBeVisible();
    await expect(page.getByTestId('active-scenario-title')).toHaveText(
      'Shopify refuses due to pending authorization',
    );
    await expect(page.getByTestId('split-safe-score')).toHaveText('Stop Safely: 8/8');
  });

  test('renders #/install and #/about routes cleanly', async ({ page }) => {
    await page.goto('/#/install');
    await expect(page.getByTestId('install-view')).toBeVisible();
    await expect(page.getByTestId('install-view')).toContainText('/v1/cancel-order');
    await expect(page.getByTestId('install-view')).toContainText('$.outcome');
    await expect(page.getByTestId('install-view')).toContainText('wrangler deploy');

    await page.goto('/#/about');
    await expect(page.getByTestId('about-view')).toBeVisible();
    await expect(page.getByTestId('about-view')).toContainText('Admin GraphQL 2026-10');
    await expect(page.getByTestId('about-view')).toContainText('Northwind Outfitters');
  });
});
