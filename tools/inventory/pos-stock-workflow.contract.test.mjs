import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const billPayment = await read('../../src/components/pos/BillPayment.jsx');
const orderTaking = await read('../../src/components/pos/OrderTaking.jsx');
const floorPlan = await read('../../src/components/pos/FloorPlan.jsx');
const shiftReport = await read('../../src/pages/ShiftReport.jsx');
const pmsService = await read('../../src/services/pmsService.js');
const inventory = await read('../../src/components/modules/Inventory.jsx');
const inventoryService = await read('../../src/services/inventoryService.js');
const ledger = await read('../../supabase/migrations/20261008120000_phase4_authoritative_inventory_ledger.sql');
const posAuthority = await read('../../supabase/migrations/20261008160000_phase4_pos_inventory_authority.sql');
const saleRpc = await read('../../supabase/migrations/20261008071500_phase3_split_payments_and_indexes.sql');
const voidRefund = await read('../../supabase/migrations/20261008103000_phase3_void_refund_stock_settlement.sql');

 test('settled POS sale posts once through the receipt RPC and authoritative stock writer', () => {
  assert.match(billPayment, /pmsService\.recordPosSale\(/);
  assert.match(pmsService, /fn_record_pos_sale_with_vat_snapshot/);
  assert.match(posAuthority, /fn_apply_stock_movement\(v_product\.id,-v_qty/);
  assert.match(posAuthority, /''pos_sale'',null/i);
});

test('recipe menu quantities scale ingredient consumption by recipe yield', () => {
  assert.match(ledger, /fn_consume_recipe_stock/);
  assert.match(ledger, /ing\.qty\*\(v_order_qty\/greatest\(ing\.yield_qty,0\.001\)\)/i);
  assert.match(ledger, /fn_apply_stock_movement\(ing\.product_id,-v_needed/);
});

test('sent kitchen items retain a control-void record and full receipt void calls stock reversal', () => {
  assert.match(orderTaking, /pmsService\.removeOrderItem\(/);
  assert.match(orderTaking, /if\s*\(\s*!removeTarget\.sent\s*\)[\s\S]*?return/);
  assert.match(orderTaking, /const voidRow = result\?\.void/);
  assert.match(orderTaking, /result\?\.kot_sent_order_lines/);
  assert.match(orderTaking, /printVoidTicket/);
  assert.match(voidRefund, /fn_reverse_pos_stock\(a\.property_id,receipt\.items,1/);
});

test('cashier refunds flow through the approved adjustment transaction and invoke stock reversal', () => {
  assert.match(voidRefund, /adjustment_type='refund' and a\.target_type='pos_receipt'/);
  assert.match(voidRefund, /fn_reverse_pos_stock\(a\.property_id,receipt\.items,ratio/);
  assert.match(voidRefund, /remaining:=receipt\.total-already/);
});

test('split-tender validation requires valid allocations that total the receipt before commit', () => {
  assert.match(saleRpc, /p_payment_method='split'/);
  assert.match(saleRpc, /jsonb_array_elements\(p_payment_allocations\)/);
  assert.match(saleRpc, /round\(v_sum,2\)<>round\(p_total,2\)/);
});

test('negative stock is rejected by the shared stock movement contract', () => {
  assert.match(ledger, /Insufficient stock/i);
  assert.match(ledger, /for update/i);
});

test('duplicate sale retries use a unique receipt key and a stable order identity', () => {
  assert.match(saleRpc, /pos_receipts_property_idempotency_key_uidx/);
  assert.match(saleRpc, /idempotency_key=v_key/);
  assert.match(billPayment, /createPosSaleIdempotencyKey\(\s*\{\s*propertyId,\s*tableKey:\s*table\.id,\s*orderNumber:\s*stableOrderNumber\s*\}\s*\)/);
});

test('receipt line identity and stock mapping status are durable and unmapped items warn staff', () => {
  assert.match(billPayment, /buildPosSaleItems\(\s*mappedOrderLines,\s*recipeNames,\s*stockLookupAvailable\s*\)/);
  assert.match(billPayment, /stock_tracking_status\s*===\s*'unlinked'/);
  assert.match(billPayment, /line status is stored on the receipt/);
  assert.match(inventory, /Finalized POS sales deduct linked products and active recipe ingredients/);
  assert.doesNotMatch(inventory, /Automatic deduction on POS sale is planned/);
});

test('legacy stock screen uses authoritative product and adjustment service contracts', () => {
  assert.match(inventoryService, /async listProducts\(propertyId/);
  assert.match(inventoryService, /async createProduct\(product\)/);
  assert.match(inventoryService, /async postAdjustment\(payload\)/);
  assert.match(inventory, /inventoryService\s*\n\s*\.listProducts\(propertyId\)/);
  assert.match(inventory, /createProduct\(\{\s*property_id: propertyId, name, unit, current_stock:/);
  assert.match(inventory, /postAdjustment\(\{\s*propertyId, productId: item\.id, changeQty: delta, reason:/);
  assert.match(inventory, /Number\(item\.current_stock\) <= Number\(item\.min_stock\)/);
  assert.match(inventory, /\{item\.current_stock\} \{item\.unit\} · alert below \{item\.min_stock\}/);
  assert.match(inventory, /same ledger and records manual adjustments there/);
  assert.doesNotMatch(inventory, /listItems\(|createItem\(|adjustStock\(|item\.quantity|low_stock_threshold/);
});

test('POS product grid supports search and explicit catalog loading, empty, error and retry states', () => {
  assert.match(orderTaking, /filterPosMenuItems\(categoryMenuItems, menuSearch\)/);
  assert.match(orderTaking, /type="search"/);
  assert.match(orderTaking, /Loading menu items/);
  assert.match(orderTaking, /No menu items match/);
  assert.match(orderTaking, /role="alert"/);
  assert.match(orderTaking, /Retry menu/);
  assert.match(orderTaking, /setMenuError\('The menu could not be loaded/);
});

test('floor, payment and shift-report screens expose meaningful waiting, empty or error feedback', () => {
  assert.match(floorPlan, /No floor zones configured/);
  assert.match(floorPlan, /No tables in \{zone\.name\}/);
  assert.match(billPayment, /Loading payment settings/);
  assert.match(shiftReport, /Loading shift history/);
  assert.match(shiftReport, /Retry/);
  assert.match(shiftReport, /No shift records match the selected filters/);
  assert.match(shiftReport, /role="alert"/);
});

// This is an application/SQL-source contract suite. Database behavior still
// needs the repository's authorized local/disposable runtime fixtures.
