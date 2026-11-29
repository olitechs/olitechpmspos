import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const shiftService = read('./shiftService.js');
const reportDefinitions = read('./reportDefinitions.js');
const closeShiftModal = read('../components/pos/CloseShiftModal.jsx');
const shiftManagementPage = read('../components/pos/ShiftManagementPage.jsx');
const shiftReceiptHistory = read('../components/pos/ShiftReceiptHistory.jsx');
const shiftReportPage = read('../pages/ShiftReport.jsx');

test('shift service returns explicit cap and truncation metadata', () => {
  assert.match(shiftService, /SHIFT_QUERY_CAP = 500/);
  assert.match(shiftService, /async listShiftsWithMeta\(propertyId, filters = null\)/);
  assert.match(shiftService, /async getShiftReceiptsWithMeta\(propertyId, shiftId\)/);
  assert.match(shiftService, /detailTruncated: truncatedSources\.length > 0/);
  assert.match(shiftService, /truncatedSources,/);
  assert.ok((shiftService.match(/\.limit\(SHIFT_QUERY_CAP\)/g) || []).length >= 5);
});

test('shift exports carry truncation and non-authoritative fallback notes', () => {
  assert.match(reportDefinitions, /truncationNotes\(\{ truncated: report\?\.detailTruncated, cap: report\?\.truncationCap \}\)/);
  assert.match(reportDefinitions, /report\?\.authorityNote \? \[report\.authorityNote\] : \[\]/);
});

test('shift screens show truncation and fallback warnings', () => {
  assert.match(closeShiftModal, /authorityNote='Final sales detail could not be refreshed after closing/);
  assert.match(closeShiftModal, /reference only/);
  assert.match(shiftManagementPage, /summary\?\.detailTruncated/);
  assert.match(shiftReceiptHistory, /receiptsMeta\.truncated/);
  assert.match(shiftReportPage, /shiftsMeta\.truncated/);
  assert.match(shiftReportPage, /selectedReport\?\.detailTruncated/);
});
