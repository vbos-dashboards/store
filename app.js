// ===== VBOS Store - Application Logic =====

(function () {
    'use strict';

    // ---- Data Layer (API-backed) ----
    const API = '/api';
    const DEFAULT_PIN = '1234';
    const MAX_PIN_ATTEMPTS = 5;
    const LOCKOUT_SECONDS = 60;

    async function api(path, opts) {
        const res = await fetch(API + path, {
            headers: { 'Content-Type': 'application/json' },
            ...opts,
            body: opts?.body ? JSON.stringify(opts.body) : undefined,
        });
        return res.json();
    }

    async function loadAllData() {
        const [s, e, d, m, p, im] = await Promise.all([
            api('/sales'), api('/expenses'), api('/debts'), api('/members'), api('/products'), api('/inventory/movements')
        ]);
        sales = s; expenses = e; debts = d; members = m; products = p; inventoryMovements = im;
    }

    let sales = [];
    let expenses = [];
    let debts = [];
    let members = [];
    let products = [];
    let inventoryMovements = [];
    let activeFilter = null;
    let currentRole = null;
    let currentMemberId = null;
    let failedAttempts = 0;
    let lockoutUntil = 0;
    let sessionTimer = null;
    let sessionEndTime = 0;
    let lowStockThresholdKg = 20;

    // ---- DOM Helpers ----
    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => document.querySelectorAll(sel);

    // ---- Bootstrap Instances (created after DOMContentLoaded) ----
    let deleteModal, bsToast;

    // ---- Utility ----
    function formatCurrency(amount) {
        return Number(amount).toLocaleString() + ' VT';
    }
    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }
    function todayISO() { return new Date().toISOString().split('T')[0]; }

    // CSV helpers
    function csvEscape(val) {
        const str = String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
            return '"' + str.replace(/"/g, '""') + '"';
        }
        return str;
    }
    function parseCSVLine(line) {
        const result = [];
        let current = '', inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (inQuotes) {
                if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
                else if (ch === '"') { inQuotes = false; }
                else { current += ch; }
            } else {
                if (ch === '"') { inQuotes = true; }
                else if (ch === ',') { result.push(current); current = ''; }
                else { current += ch; }
            }
        }
        result.push(current);
        return result;
    }

    function showToast(message, isError) {
        const toastEl = $('#toast');
        const bodyEl = $('#toastBody');
        bodyEl.textContent = message;
        toastEl.classList.toggle('toast-error', !!isError);
        bsToast.show();
    }

    // ---- Filtering ----
    function filteredSales() {
        if (!activeFilter) return sales;
        return sales.filter(s => s.date.startsWith(activeFilter));
    }
    function filteredExpenses() {
        if (!activeFilter) return expenses;
        return expenses.filter(e => e.date.startsWith(activeFilter));
    }

    // ---- Dashboard ----
    function updateDashboard() {
        const fs = filteredSales();
        const fe = filteredExpenses();
        const totalSales = fs.reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);
        const totalKilos = fs.reduce((sum, s) => sum + (s.kilos || 0), 0);
        const totalExpenses = fe.reduce((sum, e) => sum + e.amount, 0);
        const profit = totalSales - totalExpenses;

        $('#totalSales').textContent = formatCurrency(totalSales);
        const totalKilosEl = $('#totalKilos');
        if (totalKilosEl) totalKilosEl.textContent = totalKilos.toFixed(2) + ' kg';
        $('#totalExpenses').textContent = formatCurrency(totalExpenses);

        const profitEl = $('#netProfit');
        profitEl.textContent = formatCurrency(profit);
        profitEl.classList.toggle('negative', profit < 0);
        profitEl.classList.toggle('text-success', profit >= 0);
        profitEl.classList.toggle('text-danger', profit < 0);

        updateManagerDashboard(fs, fe, totalSales, profit);
    }

    function updateManagerDashboard(fs, fe, totalSales, profit) {
        const today = todayISO();
        const last7 = new Date();
        last7.setDate(last7.getDate() - 6);
        const last7ISO = last7.toISOString().split('T')[0];

        const salesToday = sales
            .filter(s => s.date === today)
            .reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);
        const itemsSoldToday = sales.filter(s => s.date === today).length;
        const weeklyRevenue = sales
            .filter(s => s.date >= last7ISO && s.date <= today)
            .reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);

        const stockQtyTotal = products.reduce((sum, p) => sum + (p.stockQty || 0), 0);
        const inventoryValue = products.reduce((sum, p) => sum + ((p.stockQty || 0) * (p.buyingPrice || 0)), 0);
        const lowStockItems = products.filter(p => (p.stockQty || 0) < (p.minStock || 20));
        const profitMargin = totalSales > 0 ? (profit / totalSales) * 100 : 0;
        const lowStockText = lowStockItems.length ? (lowStockItems.length + ' item(s) low') : 'Normal';

        $('#mgrDailySales').textContent = formatCurrency(salesToday);
        $('#mgrWeeklyRevenue').textContent = formatCurrency(weeklyRevenue);
        $('#mgrStockLevel').textContent = stockQtyTotal.toFixed(2);
        $('#mgrLowStock').textContent = lowStockText;
        $('#mgrProfitMargin').textContent = profitMargin.toFixed(1) + '%';
        $('#mgrItemsSoldToday').textContent = String(itemsSoldToday);
        const mgrTopProductEl = $('#mgrTopProduct');
        if (mgrTopProductEl) mgrTopProductEl.textContent = 'Store Item';
        $('#mgrInventoryValue').textContent = formatCurrency(inventoryValue);

        const marginEl = $('#mgrProfitMargin');
        marginEl.classList.toggle('text-success', profitMargin >= 0);
        marginEl.classList.toggle('text-danger', profitMargin < 0);
    }

    // ---- Sale Form ----
    function initSaleForm() {
        const saleDate = $('#saleDate');
        const saleProduct = $('#saleProduct');
        const saleKilos = $('#saleKilos');
        const saleCostPerKilo = $('#saleCostPerKilo');
        const saleAmount = $('#saleAmount');
        const saleNotes = $('#saleNotes');
        const saleForm = $('#saleForm');
        const salePurchaseCost = $('#salePurchaseCost');
        const saleNightProfit = $('#saleNightProfit');

        saleDate.value = todayISO();

        function updateSaleCalc() {
            const kilos = parseFloat(saleKilos.value) || 0;
            const unitPrice = parseFloat(saleCostPerKilo.value) || 0;
            const earned = kilos * unitPrice;
            saleAmount.value = earned > 0 ? String(Math.round(earned)) : '';
            const selected = products.find(p => p.id === saleProduct.value);
            const buyingPrice = selected ? (+selected.buyingPrice || 0) : 0;
            const purchaseCost = kilos * buyingPrice;
            const profit = earned - purchaseCost;
            salePurchaseCost.textContent = formatCurrency(purchaseCost);
            saleNightProfit.textContent = formatCurrency(profit);
            saleNightProfit.className = 'fs-5 fw-bold ' + (profit >= 0 ? 'text-success' : 'text-danger');
        }
        saleProduct.addEventListener('change', () => {
            const selected = products.find(p => p.id === saleProduct.value);
            if (selected) {
                saleCostPerKilo.value = String(Math.round(+selected.sellingPrice || 0));
            }
            updateSaleCalc();
        });
        saleKilos.addEventListener('input', updateSaleCalc);
        saleCostPerKilo.addEventListener('input', updateSaleCalc);

        saleForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const kilos = parseFloat(saleKilos.value);
            const costPerKilo = parseFloat(saleCostPerKilo.value);
            const amount = (parseFloat(saleKilos.value) || 0) * (parseFloat(saleCostPerKilo.value) || 0);
            if (!kilos || kilos <= 0) { showToast('Please enter a valid quantity', true); return; }
            if (!costPerKilo || costPerKilo <= 0) { showToast('Please enter a valid unit price', true); return; }
            if (!amount || amount <= 0) { showToast('Please enter a valid amount earned', true); return; }

            await api('/sales', {
                method: 'POST', body: {
                    date: saleDate.value, kilos, costPerKilo, amount, notes: saleNotes.value.trim()
                }
            });
            saleForm.reset();
            saleDate.value = todayISO();
            saleProduct.value = '';
            salePurchaseCost.textContent = '0 VT';
            saleNightProfit.textContent = '0 VT';
            saleNightProfit.className = 'fs-5 fw-bold text-success';
            showToast('Daily sales recorded!');
            await refreshAll();
        });
    }

    function populateSaleProductDropdown() {
        const sel = $('#saleProduct');
        if (!sel) return;
        const currentVal = sel.value;
        sel.innerHTML = '<option value="">-- Select Product --</option>';
        [...products]
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
            .forEach(p => {
                const opt = document.createElement('option');
                opt.value = p.id;
                opt.textContent = `${p.productId} - ${p.name}`;
                sel.appendChild(opt);
            });
        if (currentVal) sel.value = currentVal;
    }

    // ---- Expense Form ----
    function initExpenseForm() {
        const expenseDate = $('#expenseDate');
        const expenseForm = $('#expenseForm');
        expenseDate.value = todayISO();

        expenseForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const amount = parseFloat($('#expenseAmount').value);
            const description = $('#expenseDescription').value.trim();
            if (!description) { showToast('Please enter a description', true); return; }
            if (!amount || amount < 0) { showToast('Please enter a valid amount', true); return; }

            await api('/expenses', {
                method: 'POST', body: {
                    date: expenseDate.value,
                    category: $('#expenseCategory').value,
                    description,
                    amount,
                    notes: $('#expenseNotes').value.trim(),
                }
            });
            expenseForm.reset();
            expenseDate.value = todayISO();
            showToast('Expense recorded!');
            await refreshAll();
        });
    }

    // ---- Delete Handling (Bootstrap Modal) ----
    let pendingDeleteType = null;
    let pendingDeleteId = null;

    function requestDelete(type, id) {
        pendingDeleteType = type;
        pendingDeleteId = id;
        deleteModal.show();
    }

    function initDeleteModal() {
        deleteModal = new bootstrap.Modal($('#confirmModal'));
        const deletePinInput = $('#deletePinInput');
        const deletePinError = $('#deletePinError');

        // Reset PIN field when modal opens
        $('#confirmModal').addEventListener('show.bs.modal', () => {
            deletePinInput.value = '';
            deletePinError.style.display = 'none';
        });
        $('#confirmModal').addEventListener('shown.bs.modal', () => {
            deletePinInput.focus();
        });

        // Allow Enter key in PIN field
        deletePinInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); $('#confirmDelete').click(); }
        });

        $('#confirmDelete').addEventListener('click', async () => {
            // Verify PIN before deleting
            const pinCheck = await api('/auth/verify', { method: 'POST', body: { pin: deletePinInput.value } });
            if (!pinCheck.valid) {
                deletePinError.style.display = 'block';
                deletePinInput.value = '';
                deletePinInput.focus();
                return;
            }

            if (pendingDeleteType === 'sale') {
                await api('/sales/' + pendingDeleteId, { method: 'DELETE' });
                showToast('Sale deleted');
            } else if (pendingDeleteType === 'expense') {
                await api('/expenses/' + pendingDeleteId, { method: 'DELETE' });
                showToast('Expense deleted');
            } else if (pendingDeleteType === 'debt') {
                await api('/debts/' + pendingDeleteId, { method: 'DELETE' });
                showToast('Debt deleted');
            } else if (pendingDeleteType === 'member') {
                await api('/members/' + pendingDeleteId, { method: 'DELETE' });
                showToast('Member removed');
            } else if (pendingDeleteType === 'product') {
                await api('/products/' + pendingDeleteId, { method: 'DELETE' });
                showToast('Product deleted');
            }
            deleteModal.hide();
            pendingDeleteType = null;
            pendingDeleteId = null;
            await refreshAll();
        });
    }

    // ---- Render Sales Table ----
    function renderSalesTable() {
        const fs = filteredSales().sort((a, b) => b.date.localeCompare(a.date));
        const tbody = $('#salesTableBody');
        const noMsg = $('#noSalesMsg');
        noMsg.style.display = fs.length ? 'none' : 'block';
        tbody.innerHTML = '';

        fs.forEach(s => {
            const amount = s.amount || (s.kilos || 0) * (s.pricePerKilo || 0);
            const kilos = s.kilos || 0;
            const costPerKilo = s.costPerKilo || s.pricePerKilo || 0;
            const purchaseCost = kilos * costPerKilo;
            const nightProfit = amount - purchaseCost;
            const profitClass = nightProfit >= 0 ? 'text-success' : 'text-danger';
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${escapeHtml(s.date)}</td>
                <td>${kilos.toFixed(2)} kg</td>
                <td>${formatCurrency(costPerKilo)}</td>
                <td class="text-danger">${formatCurrency(purchaseCost)}</td>
                <td><strong class="text-gold">${formatCurrency(amount)}</strong></td>
                <td class="${profitClass} fw-bold">${formatCurrency(nightProfit)}</td>
                <td class="text-muted">${escapeHtml(s.notes || '—')}</td>
                <td class="text-center"><button class="btn-icon-delete" title="Delete"><i class="bi bi-trash"></i></button></td>
            `;
            tr.querySelector('.btn-icon-delete').addEventListener('click', () => requestDelete('sale', s.id));
            tbody.appendChild(tr);
        });
    }

    // ---- Render Expenses Table ----
    function renderExpensesTable() {
        const fe = filteredExpenses().sort((a, b) => b.date.localeCompare(a.date));
        const tbody = $('#expensesTableBody');
        const noMsg = $('#noExpensesMsg');
        noMsg.style.display = fe.length ? 'none' : 'block';
        tbody.innerHTML = '';

        const totals = fe.reduce((acc, e) => {
            const c = String(e.category || '').toLowerCase();
            if (c === 'transport') acc.transport += (+e.amount || 0);
            if (c === 'electricity' || c === 'electricity bill') acc.electricity += (+e.amount || 0);
            if (c === 'staff wages') acc.staffWages += (+e.amount || 0);
            if (c === 'shop rent' || c === 'rent') acc.shopRent += (+e.amount || 0);
            return acc;
        }, { transport: 0, electricity: 0, staffWages: 0, shopRent: 0 });

        const expTransportTotal = $('#expTransportTotal');
        const expElectricityTotal = $('#expElectricityTotal');
        const expStaffWagesTotal = $('#expStaffWagesTotal');
        const expShopRentTotal = $('#expShopRentTotal');
        if (expTransportTotal) expTransportTotal.textContent = formatCurrency(totals.transport);
        if (expElectricityTotal) expElectricityTotal.textContent = formatCurrency(totals.electricity);
        if (expStaffWagesTotal) expStaffWagesTotal.textContent = formatCurrency(totals.staffWages);
        if (expShopRentTotal) expShopRentTotal.textContent = formatCurrency(totals.shopRent);

        fe.forEach(e => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${escapeHtml(e.date)}</td>
                <td><span class="badge bg-secondary bg-opacity-50">${escapeHtml(e.category)}</span></td>
                <td>${escapeHtml(e.description)}</td>
                <td><strong class="text-danger">${formatCurrency(e.amount)}</strong></td>
                <td class="text-muted">${escapeHtml(e.notes || '—')}</td>
                <td class="text-center"><button class="btn-icon-delete" title="Delete"><i class="bi bi-trash"></i></button></td>
            `;
            tr.querySelector('.btn-icon-delete').addEventListener('click', () => requestDelete('expense', e.id));
            tbody.appendChild(tr);
        });
    }

    // ---- Render Daily Summary ----
    function renderDailySummary() {
        const fs = filteredSales();
        const fe = filteredExpenses();
        const dateSet = new Set();
        fs.forEach(s => dateSet.add(s.date));
        fe.forEach(e => dateSet.add(e.date));

        const dates = Array.from(dateSet).sort((a, b) => b.localeCompare(a));
        const tbody = $('#summaryTableBody');
        const noMsg = $('#noSummaryMsg');
        noMsg.style.display = dates.length ? 'none' : 'block';
        tbody.innerHTML = '';

        dates.forEach(date => {
            const daySalesEntries = fs.filter(s => s.date === date);
            const dayKilos = daySalesEntries.reduce((sum, s) => sum + (s.kilos || 0), 0);
            const dayPurchaseCost = daySalesEntries.reduce((sum, s) => sum + (s.kilos || 0) * (s.costPerKilo || s.pricePerKilo || 0), 0);
            const daySales = daySalesEntries.reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);
            const dayExpenses = fe.filter(e => e.date === date).reduce((sum, e) => sum + e.amount, 0);
            const dayProfit = daySales - dayPurchaseCost - dayExpenses;

            let profitClass = 'profit-zero';
            if (dayProfit > 0) profitClass = 'profit-positive';
            else if (dayProfit < 0) profitClass = 'profit-negative';

            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${escapeHtml(date)}</td>
                <td>${dayKilos.toFixed(2)} kg</td>
                <td>${formatCurrency(dayPurchaseCost)}</td>
                <td>${formatCurrency(daySales)}</td>
                <td>${formatCurrency(dayExpenses)}</td>
                <td class="${profitClass}">${formatCurrency(dayProfit)}</td>
            `;
            tbody.appendChild(tr);
        });
    }

    // ---- Filter ----
    function initFilter() {
        $('#btnFilterApply').addEventListener('click', () => {
            const val = $('#filterMonth').value;
            if (!val) { showToast('Select a month first', true); return; }
            activeFilter = val;
            refreshAll();
        });
        $('#btnFilterClear').addEventListener('click', () => {
            activeFilter = null;
            $('#filterMonth').value = '';
            refreshAll();
        });
    }

    // ---- Report Generation ----
    function initReport() {
        const reportMonth = $('#reportMonth');
        const btnGenerate = $('#btnGenerateReport');
        const btnPrint = $('#btnPrintReport');
        const reportOutput = $('#reportOutput');
        const reportContent = $('#reportContent');

        btnGenerate.addEventListener('click', () => {
            const month = reportMonth.value;
            if (!month) { showToast('Select a month first', true); return; }

            const [year, mon] = month.split('-');
            const monthName = new Date(year, parseInt(mon) - 1).toLocaleString('default', { month: 'long', year: 'numeric' });

            const ms = sales.filter(s => s.date.startsWith(month));
            const me = expenses.filter(e => e.date.startsWith(month));

            const totalSalesAmt = ms.reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);
            const totalKilos = ms.reduce((sum, s) => sum + (s.kilos || 0), 0);
            const totalPurchaseCost = ms.reduce((sum, s) => sum + (s.kilos || 0) * (s.costPerKilo || s.pricePerKilo || 0), 0);
            const totalExpensesAmt = me.reduce((sum, e) => sum + e.amount, 0);
            const netProfit = totalSalesAmt - totalPurchaseCost - totalExpensesAmt;

            const expByCat = {};
            me.forEach(e => { expByCat[e.category] = (expByCat[e.category] || 0) + e.amount; });

            const dateSet = new Set();
            ms.forEach(s => dateSet.add(s.date));
            me.forEach(e => dateSet.add(e.date));
            const dates = Array.from(dateSet).sort();

            const dailyRows = dates.map(date => {
                const dayS = ms.filter(s => s.date === date);
                const dayE = me.filter(e => e.date === date);
                const dKilos = dayS.reduce((sum, s) => sum + (s.kilos || 0), 0);
                const dPurchase = dayS.reduce((sum, s) => sum + (s.kilos || 0) * (s.costPerKilo || s.pricePerKilo || 0), 0);
                const dSales = dayS.reduce((sum, s) => sum + (s.amount || (s.kilos || 0) * (s.pricePerKilo || 0)), 0);
                const dExp = dayE.reduce((sum, e) => sum + e.amount, 0);
                const dProfit = dSales - dPurchase - dExp;
                return `<tr>
                    <td>${escapeHtml(date)}</td>
                    <td>${dKilos.toFixed(2)} kg</td>
                    <td>${formatCurrency(dPurchase)}</td>
                    <td>${formatCurrency(dSales)}</td>
                    <td>${formatCurrency(dExp)}</td>
                    <td class="${dProfit >= 0 ? 'profit-positive' : 'profit-negative'}">${formatCurrency(dProfit)}</td>
                </tr>`;
            }).join('');

            const expRows = Object.entries(expByCat).sort((a, b) => b[1] - a[1]).map(([cat, amt]) =>
                `<tr><td>${escapeHtml(cat)}</td><td>${formatCurrency(amt)}</td></tr>`
            ).join('');

            const profitClass = netProfit >= 0 ? 'profit-positive' : 'profit-negative';
            const today = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

            reportContent.innerHTML = `
                <div class="report-header">
                    <img src="logo.png" alt="Logo" class="report-logo">
                    <h2>Indigenous Trade Limited</h2>
                    <h3>VBOS Cooperative Store</h3>
                    <p class="report-period">Monthly Report &mdash; ${escapeHtml(monthName)}</p>
                    <p class="report-date">Generated: ${today}</p>
                </div>
                <div class="report-summary-cards">
                    <div class="report-card"><span class="report-card-label">Total Sales</span><span class="report-card-value">${formatCurrency(totalSalesAmt)}</span></div>
                    <div class="report-card"><span class="report-card-label">Total Kilos</span><span class="report-card-value">${totalKilos.toFixed(2)} kg</span></div>
                    <div class="report-card"><span class="report-card-label">Purchase Cost</span><span class="report-card-value">${formatCurrency(totalPurchaseCost)}</span></div>
                    <div class="report-card"><span class="report-card-label">Expenses</span><span class="report-card-value">${formatCurrency(totalExpensesAmt)}</span></div>
                    <div class="report-card"><span class="report-card-label">Net Profit</span><span class="report-card-value ${profitClass}">${formatCurrency(netProfit)}</span></div>
                </div>
                <h4>Expenses by Category</h4>
                <table class="report-table"><thead><tr><th>Category</th><th>Amount</th></tr></thead>
                <tbody>${expRows || '<tr><td colspan="2" class="text-center text-muted fst-italic">No expenses</td></tr>'}</tbody></table>
                <h4>Daily Breakdown</h4>
                <table class="report-table"><thead><tr><th>Date</th><th>Kilos</th><th>Purchase</th><th>Sales</th><th>Expenses</th><th>Profit</th></tr></thead>
                <tbody>${dailyRows || '<tr><td colspan="6" class="text-center text-muted fst-italic">No records</td></tr>'}</tbody></table>
                <div class="report-footer">
                    <p>Prepared for Committee Meeting</p>
                    <p><em>Indigenous Trade Limited &mdash; Together Yumi Build</em></p>
                    <div class="signature-lines">
                        <div class="sig-line"><span>Prepared by</span></div>
                        <div class="sig-line"><span>Approved by</span></div>
                    </div>
                </div>`;

            reportOutput.style.display = 'block';
            btnPrint.style.display = '';
            showToast('Report generated!');
        });

        btnPrint.addEventListener('click', () => {
            const printWindow = window.open('', '_blank');
            printWindow.document.write(`<!DOCTYPE html>
<html><head><title>Committee Report - Indigenous Trade Limited</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Inter','Segoe UI',sans-serif;color:#222;padding:30px;line-height:1.6}
.report-header{text-align:center;margin-bottom:24px;border-bottom:3px solid #d4a017;padding-bottom:16px}
.report-logo{width:80px;height:80px;border-radius:50%;margin-bottom:8px}
.report-header h2{font-size:1.5rem;color:#333}
.report-header h3{font-size:1.1rem;color:#666;font-weight:400}
.report-period{font-size:1rem;font-weight:700;margin-top:8px;color:#444}
.report-date{font-size:.85rem;color:#888;margin-top:4px}
.report-summary-cards{display:flex;gap:12px;margin:20px 0}
.report-card{flex:1;border:2px solid #d4a017;border-radius:8px;padding:12px;text-align:center}
.report-card-label{display:block;font-size:.7rem;text-transform:uppercase;color:#888;margin-bottom:4px;font-weight:600}
.report-card-value{display:block;font-size:1.2rem;font-weight:700;color:#333}
.profit-positive{color:#27ae60!important}
.profit-negative{color:#e74c3c!important}
h4{margin:20px 0 8px;font-size:1rem;color:#333;border-bottom:1px solid #ddd;padding-bottom:4px}
table{width:100%;border-collapse:collapse;margin-bottom:16px;font-size:.85rem}
th{background:#f5f5f5;padding:8px 10px;text-align:left;border-bottom:2px solid #ddd;font-weight:700;color:#555;text-transform:uppercase;font-size:.75rem}
td{padding:7px 10px;border-bottom:1px solid #eee}
.report-footer{margin-top:30px;text-align:center;border-top:2px solid #d4a017;padding-top:16px;color:#666}
.report-footer em{color:#999}
.signature-lines{display:flex;gap:60px;justify-content:center;margin-top:40px}
.sig-line{text-align:center}
.sig-line span{display:block;border-top:1px solid #999;padding-top:6px;min-width:160px;font-size:.8rem;color:#888;margin-top:50px}
@media print{body{padding:15px}}
</style></head><body>${$('#reportContent').innerHTML}</body></html>`);
            printWindow.document.close();
            printWindow.focus();
            printWindow.print();
        });
    }

    // ---- Debt Form ----
    function initDebtForm() {
        const debtDate = $('#debtDate');
        const debtForm = $('#debtForm');
        const debtMemberSel = $('#debtMember');
        const debtMemberOther = $('#debtMemberOther');
        debtDate.value = todayISO();

        // Toggle "Other" text input when selected
        debtMemberSel.addEventListener('change', () => {
            if (debtMemberSel.value === '__other__') {
                debtMemberOther.classList.remove('d-none');
                debtMemberOther.required = true;
                debtMemberOther.focus();
            } else {
                debtMemberOther.classList.add('d-none');
                debtMemberOther.required = false;
                debtMemberOther.value = '';
            }
        });

        debtForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            let member = debtMemberSel.value === '__other__' ? debtMemberOther.value.trim() : debtMemberSel.value;
            const amount = parseFloat($('#debtAmount').value);
            const notes = $('#debtNotes').value.trim();
            if (!member) { showToast('Select or enter a member name', true); return; }
            if (!amount || amount <= 0) { showToast('Enter a valid amount', true); return; }

            await api('/debts', {
                method: 'POST', body: {
                    date: debtDate.value, member, amount, notes
                }
            });
            debtForm.reset();
            debtDate.value = todayISO();
            debtMemberOther.classList.add('d-none');
            debtMemberOther.required = false;
            populateDebtMemberDropdown();
            showToast('Debt recorded for ' + member);
            await refreshAll();
        });
    }

    // ---- Populate Debt Member Dropdown ----
    function populateDebtMemberDropdown() {
        const sel = $('#debtMember');
        if (!sel) return;
        const currentVal = sel.value;
        sel.innerHTML = '<option value="">-- Select Member --</option>';
        const sorted = [...members].sort((a, b) => a.name.localeCompare(b.name));
        sorted.forEach(m => {
            const opt = document.createElement('option');
            opt.value = m.name;
            opt.textContent = (m.memberId ? m.memberId + ' — ' : '') + m.name + (m.role && m.role !== 'Member' ? ' (' + m.role + ')' : '');
            sel.appendChild(opt);
        });
        const otherOpt = document.createElement('option');
        otherOpt.value = '__other__';
        otherOpt.textContent = '+ Other (type name)';
        sel.appendChild(otherOpt);
        if (currentVal) sel.value = currentVal;
    }

    // ---- Render Debts ----
    function renderDebtsTable() {
        const sorted = [...debts].sort((a, b) => {
            if (a.paid !== b.paid) return a.paid ? 1 : -1;
            return b.date.localeCompare(a.date);
        });
        const tbody = $('#debtsTableBody');
        const noMsg = $('#noDebtsMsg');
        noMsg.style.display = sorted.length ? 'none' : 'block';
        tbody.innerHTML = '';

        const totalOwed = debts.reduce((sum, d) => sum + d.amount, 0);
        const totalPaid = debts.filter(d => d.paid).reduce((sum, d) => sum + d.amount, 0);
        $('#totalDebtOwed').textContent = formatCurrency(totalOwed);
        $('#totalDebtPaid').textContent = formatCurrency(totalPaid);
        $('#totalDebtOutstanding').textContent = formatCurrency(totalOwed - totalPaid);

        sorted.forEach(d => {
            const tr = document.createElement('tr');
            if (d.paid) tr.classList.add('opacity-50');
            const statusBadge = d.paid
                ? `<span class="badge bg-success"><i class="bi bi-check-circle me-1"></i>Paid${d.paidDate ? ' (' + d.paidDate + ')' : ''}</span>`
                : `<span class="badge bg-warning text-dark"><i class="bi bi-clock me-1"></i>Unpaid</span>`;

            let actionBtns = '';
            if (!d.paid) {
                actionBtns = `<button class="btn btn-sm btn-outline-success btn-mark-paid me-1" title="Mark as Paid"><i class="bi bi-check2-circle"></i></button>`;
            }
            actionBtns += `<button class="btn-icon-delete" title="Delete"><i class="bi bi-trash"></i></button>`;

            tr.innerHTML = `
                <td>${escapeHtml(d.date)}</td>
                <td><strong>${escapeHtml(d.member)}</strong></td>
                <td class="${d.paid ? 'text-muted' : 'text-warning'} fw-bold">${formatCurrency(d.amount)}</td>
                <td class="text-muted">${escapeHtml(d.notes || '—')}</td>
                <td>${statusBadge}</td>
                <td class="text-center text-nowrap">${actionBtns}</td>
            `;

            const markBtn = tr.querySelector('.btn-mark-paid');
            if (markBtn) {
                markBtn.addEventListener('click', async () => {
                    await api('/debts/' + d.id + '/pay', { method: 'PUT', body: { paidDate: todayISO() } });
                    showToast(d.member + '\'s debt marked as paid!');
                    await refreshAll();
                });
            }
            tr.querySelector('.btn-icon-delete').addEventListener('click', () => requestDelete('debt', d.id));
            tbody.appendChild(tr);
        });
    }

    // ---- Member Form ----
    let editingMemberId = null;

    function initMemberForm() {
        const memberForm = $('#memberForm');
        const memberJoined = $('#memberJoined');
        const memberIdInput = $('#memberIdInput');
        const memberFeeStatus = $('#memberFeeStatus');
        const memberFeePaidWrap = $('#memberFeePaidAmountWrap');
        memberJoined.value = todayISO();

        // Show/hide partial paid amount field
        memberFeeStatus.addEventListener('change', () => {
            memberFeePaidWrap.style.display = memberFeeStatus.value === 'Partial' ? '' : 'none';
        });

        memberForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const memberId = memberIdInput.value.trim();
            const pin = ($('#memberPinInput').value || '').trim() || '0000';
            const name = $('#memberName').value.trim();
            const phone = $('#memberPhone').value.trim();
            const role = $('#memberRole').value;
            const fee = parseFloat($('#memberFee').value) || 0;
            const feeStatus = memberFeeStatus.value;
            const feePaidAmount = feeStatus === 'Partial' ? (parseFloat($('#memberFeePaidAmount').value) || 0) : (feeStatus === 'Paid' ? fee : 0);
            const notes = $('#memberNotes').value.trim();
            if (!memberId) { showToast('Enter a member ID', true); return; }
            if (!name) { showToast('Enter member name', true); return; }

            const consumption = parseFloat($('#memberConsumption').value) || 0;
            const body = { memberId, pin, name, phone, role, joined: memberJoined.value, fee, feeStatus, feePaidAmount, consumption, notes };

            if (editingMemberId) {
                const result = await api('/members/' + editingMemberId, { method: 'PUT', body });
                if (result.error) { showToast(result.error, true); return; }
                editingMemberId = null;
                memberIdInput.readOnly = false;
                $('#memberSubmitBtn').innerHTML = '<i class="bi bi-check-lg me-1"></i>Add Member';
                showToast('Member updated');
            } else {
                const result = await api('/members', { method: 'POST', body });
                if (result.error) { showToast(result.error, true); return; }
                showToast('Member added: ' + name);
            }
            memberForm.reset();
            memberJoined.value = todayISO();
            memberFeePaidWrap.style.display = 'none';
            await refreshAll();
        });

        // Search
        $('#memberSearch').addEventListener('input', () => renderMembersTable());

        // ---- Import CSV ----
        const importBtn = $('#btnImportMembers');
        const importFile = $('#importMembersFile');
        importBtn.addEventListener('click', () => importFile.click());
        importFile.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (evt) => {
                const text = evt.target.result;
                const lines = text.split(/\r?\n/).filter(l => l.trim());
                if (lines.length < 2) { showToast('CSV file is empty or has no data rows', true); return; }

                // Parse header to detect column order
                const header = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/[^a-z ]/g, ''));
                const colMap = {};
                const aliases = {
                    'member id': 'memberId', 'memberid': 'memberId', 'id': 'memberId',
                    'name': 'name', 'full name': 'name', 'fullname': 'name',
                    'phone': 'phone', 'telephone': 'phone', 'tel': 'phone',
                    'role': 'role', 'position': 'role',
                    'joined': 'joined', 'date joined': 'joined', 'datejoined': 'joined',
                    'fee': 'fee', 'membership fee': 'fee',
                    'fee status': 'feeStatus', 'feestatus': 'feeStatus', 'status': 'feeStatus',
                    'consumption': 'consumption', 'total consumption': 'consumption',
                    'notes': 'notes', 'note': 'notes',
                };
                header.forEach((h, i) => {
                    if (aliases[h]) colMap[aliases[h]] = i;
                });

                if (colMap.name === undefined) {
                    showToast('CSV must have a "Name" column', true);
                    importFile.value = '';
                    return;
                }

                const bulkList = [];
                let skipped = 0;
                for (let i = 1; i < lines.length; i++) {
                    const cols = parseCSVLine(lines[i]);
                    const get = (key) => cols[colMap[key]]?.trim() || '';
                    const name = get('name');
                    if (!name) { skipped++; continue; }
                    bulkList.push({
                        memberId: get('memberId') || '',
                        name,
                        phone: get('phone'),
                        role: get('role') || 'Member',
                        joined: get('joined') || todayISO(),
                        fee: parseFloat(get('fee')) || 0,
                        feeStatus: get('feeStatus') || 'Unpaid',
                        feePaidAmount: 0,
                        consumption: parseFloat(get('consumption')) || 0,
                        notes: get('notes'),
                    });
                }
                const result = await api('/members/bulk', { method: 'POST', body: { members: bulkList } });
                await refreshAll();
                showToast(result.added + ' members imported' + (skipped ? ' (' + skipped + ' skipped/duplicate)' : ''));
                importFile.value = '';
            };
            reader.readAsText(file);
        });

        // ---- Export CSV ----
        $('#btnExportMembers').addEventListener('click', () => {
            if (!members.length) { showToast('No members to export', true); return; }
            const headers = ['Member ID', 'Name', 'Phone', 'Role', 'Joined', 'Fee', 'Fee Status', 'Consumption', 'Notes'];
            const rows = members.map(m => [
                csvEscape(m.memberId || ''),
                csvEscape(m.name),
                csvEscape(m.phone || ''),
                csvEscape(m.role || 'Member'),
                csvEscape(m.joined || ''),
                m.fee || 0,
                csvEscape(m.feeStatus || 'Unpaid'),
                m.consumption || 0,
                csvEscape(m.notes || ''),
            ].join(','));
            const csv = [headers.join(','), ...rows].join('\n');
            const blob = new Blob([csv], { type: 'text/csv' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'members_' + todayISO() + '.csv';
            a.click();
            URL.revokeObjectURL(url);
            showToast('Members exported!');
        });
    }

    function editMember(id) {
        const m = members.find(x => x.id === id);
        if (!m) return;
        editingMemberId = id;
        $('#memberIdInput').value = m.memberId || '';
        $('#memberPinInput').value = m.pin || '';
        $('#memberName').value = m.name;
        $('#memberPhone').value = m.phone || '';
        $('#memberRole').value = m.role || 'Member';
        $('#memberJoined').value = m.joined || '';
        $('#memberFee').value = m.fee || '';
        $('#memberFeeStatus').value = m.feeStatus || 'Unpaid';
        $('#memberFeePaidAmountWrap').style.display = (m.feeStatus === 'Partial') ? '' : 'none';
        $('#memberFeePaidAmount').value = m.feePaidAmount || '';
        $('#memberConsumption').value = m.consumption || '';
        $('#memberNotes').value = m.notes || '';
        $('#memberSubmitBtn').innerHTML = '<i class="bi bi-pencil me-1"></i>Update Member';
        // Scroll to form
        $('#tab-members').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // ---- Render Members Table ----
    function renderMembersTable() {
        const searchVal = ($('#memberSearch')?.value || '').toLowerCase();
        const filtered = members
            .filter(m => !searchVal || m.name.toLowerCase().includes(searchVal) || (m.role || '').toLowerCase().includes(searchVal) || (m.phone || '').includes(searchVal) || (m.memberId || '').toLowerCase().includes(searchVal))
            .sort((a, b) => a.name.localeCompare(b.name));

        const tbody = $('#membersTableBody');
        const noMsg = $('#noMembersMsg');
        if (!tbody) return;
        noMsg.style.display = filtered.length ? 'none' : 'block';
        tbody.innerHTML = '';
        $('#memberCount').textContent = members.length;

        // Fee summary
        const totalFees = members.reduce((sum, m) => sum + (m.fee || 0), 0);
        const collected = members.reduce((sum, m) => {
            if (m.feeStatus === 'Paid') return sum + (m.fee || 0);
            if (m.feeStatus === 'Partial') return sum + (m.feePaidAmount || 0);
            return sum;
        }, 0);
        $('#feesCollected').textContent = formatCurrency(collected);
        $('#feesOutstanding').textContent = formatCurrency(totalFees - collected);

        const roleBadgeColors = {
            'Chairman': 'bg-gold text-dark',
            'Treasurer': 'bg-info text-dark',
            'Secretary': 'bg-primary',
            'Committee': 'bg-warning text-dark',
            'Staff': 'bg-secondary',
            'Member': 'bg-secondary bg-opacity-50',
        };

        filtered.forEach(m => {
            const tr = document.createElement('tr');
            const badgeClass = roleBadgeColors[m.role] || 'bg-secondary bg-opacity-50';

            const feeStatusBadge = {
                'Paid': '<span class="badge bg-success">Paid</span>',
                'Partial': '<span class="badge bg-info text-dark">Partial (' + formatCurrency(m.feePaidAmount || 0) + ')</span>',
                'Exempt': '<span class="badge bg-secondary">Exempt</span>',
                'Unpaid': '<span class="badge bg-warning text-dark">Unpaid</span>',
            };

            tr.innerHTML = `
                <td><span class="badge bg-dark border border-gold-subtle text-gold fw-bold">${escapeHtml(m.memberId || '—')}</span></td>
                <td><strong>${escapeHtml(m.name)}</strong></td>
                <td class="text-muted">${escapeHtml(m.phone || '—')}</td>
                <td><span class="badge ${badgeClass}">${escapeHtml(m.role || 'Member')}</span></td>
                <td class="text-muted">${escapeHtml(m.joined || '—')}</td>
                <td class="fw-bold">${m.fee ? formatCurrency(m.fee) : '—'}</td>
                <td>${feeStatusBadge[m.feeStatus] || feeStatusBadge['Unpaid']}</td>
                <td class="fw-bold text-info">${m.consumption ? formatCurrency(m.consumption) : '—'}</td>
                <td class="text-muted">${escapeHtml(m.notes || '—')}</td>
                <td class="text-center text-nowrap">
                    <button class="btn btn-sm btn-outline-gold btn-edit-member me-1" title="Edit"><i class="bi bi-pencil"></i></button>
                    <button class="btn btn-sm btn-outline-warning btn-reset-member-pin me-1" title="Reset PIN"><i class="bi bi-key"></i></button>
                    <button class="btn-icon-delete" title="Delete"><i class="bi bi-trash"></i></button>
                </td>
            `;
            tr.querySelector('.btn-edit-member').addEventListener('click', () => editMember(m.id));
            tr.querySelector('.btn-reset-member-pin').addEventListener('click', async () => {
                const ok = confirm('Reset PIN for ' + m.name + ' (' + (m.memberId || 'No ID') + ') to 0000?');
                if (!ok) return;
                const result = await api('/members/' + m.id + '/reset-pin', { method: 'PUT' });
                if (result.error) {
                    showToast(result.error, true);
                    return;
                }
                showToast('PIN reset to 0000 for ' + m.name);
            });
            tr.querySelector('.btn-icon-delete').addEventListener('click', () => requestDelete('member', m.id));
            tbody.appendChild(tr);
        });
    }

    // ---- Render Read-Only Members Directory ----
    function renderViewMembersTable() {
        const searchVal = ($('#viewMemberSearch')?.value || '').toLowerCase();
        const filtered = members
            .filter(m => !searchVal || m.name.toLowerCase().includes(searchVal) || (m.role || '').toLowerCase().includes(searchVal) || (m.phone || '').includes(searchVal) || (m.memberId || '').toLowerCase().includes(searchVal))
            .sort((a, b) => a.name.localeCompare(b.name));

        const tbody = $('#viewMembersTableBody');
        const noMsg = $('#noViewMembersMsg');
        if (!tbody) return;
        noMsg.style.display = filtered.length ? 'none' : 'block';
        tbody.innerHTML = '';
        $('#viewMemberCount').textContent = members.length;

        const totalFees = members.reduce((sum, m) => sum + (m.fee || 0), 0);
        const collected = members.reduce((sum, m) => {
            if (m.feeStatus === 'Paid') return sum + (m.fee || 0);
            if (m.feeStatus === 'Partial') return sum + (m.feePaidAmount || 0);
            return sum;
        }, 0);
        $('#viewFeesCollected').textContent = formatCurrency(collected);
        $('#viewFeesOutstanding').textContent = formatCurrency(totalFees - collected);

        const roleBadgeColors = {
            'Chairman': 'bg-gold text-dark',
            'Treasurer': 'bg-info text-dark',
            'Secretary': 'bg-primary',
            'Committee': 'bg-warning text-dark',
            'Staff': 'bg-secondary',
            'Member': 'bg-secondary bg-opacity-50',
        };

        const feeStatusBadges = {
            'Paid': '<span class="badge bg-success">Paid</span>',
            'Partial': '',
            'Exempt': '<span class="badge bg-secondary">Exempt</span>',
            'Unpaid': '<span class="badge bg-warning text-dark">Unpaid</span>',
        };

        filtered.forEach(m => {
            const tr = document.createElement('tr');
            const badgeClass = roleBadgeColors[m.role] || 'bg-secondary bg-opacity-50';
            const feeBadge = m.feeStatus === 'Partial'
                ? '<span class="badge bg-info text-dark">Partial (' + formatCurrency(m.feePaidAmount || 0) + ')</span>'
                : (feeStatusBadges[m.feeStatus] || feeStatusBadges['Unpaid']);
            tr.innerHTML = `
                <td><span class="badge bg-dark border border-gold-subtle text-gold fw-bold">${escapeHtml(m.memberId || '—')}</span></td>
                <td><strong>${escapeHtml(m.name)}</strong></td>
                <td class="text-muted">${escapeHtml(m.phone || '—')}</td>
                <td><span class="badge ${badgeClass}">${escapeHtml(m.role || 'Member')}</span></td>
                <td class="text-muted">${escapeHtml(m.joined || '—')}</td>
                <td class="fw-bold">${m.fee ? formatCurrency(m.fee) : '—'}</td>
                <td>${feeBadge}</td>
                <td class="fw-bold text-info">${m.consumption ? formatCurrency(m.consumption) : '—'}</td>
            `;
            tbody.appendChild(tr);
        });
    }

    // ---- Product Management ----
    let editingProductId = null;

    function initProductForm() {
        const productForm = $('#productForm');
        if (!productForm) return;

        productForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const productId = $('#productIdInput').value.trim();
            const name = $('#productNameInput').value.trim();
            const category = $('#productCategoryInput').value.trim();
            const buyingPrice = parseFloat($('#productBuyingPriceInput').value) || 0;
            const sellingPrice = parseFloat($('#productSellingPriceInput').value) || 0;
            const stockQty = parseFloat($('#productStockQtyInput').value) || 0;
            const minStock = parseFloat($('#productMinStockInput').value) || 20;
            const barcode = $('#productBarcodeInput').value.trim();
            const supplier = $('#productSupplierInput').value.trim();

            if (!productId || !name) {
                showToast('Product ID and Product Name are required', true);
                return;
            }

            const body = { productId, name, category, buyingPrice, sellingPrice, stockQty, minStock, barcode, supplier };
            let result;
            if (editingProductId) {
                result = await api('/products/' + editingProductId, { method: 'PUT', body });
                if (result.error) { showToast(result.error, true); return; }
                showToast('Product updated');
            } else {
                result = await api('/products', { method: 'POST', body });
                if (result.error) { showToast(result.error, true); return; }
                showToast('Product added');
            }

            editingProductId = null;
            productForm.reset();
            $('#productSubmitBtn').innerHTML = '<i class="bi bi-check-lg me-1"></i>Add Product';
            await refreshAll();
        });

        const productSearch = $('#productSearch');
        if (productSearch) productSearch.addEventListener('input', () => renderProductsTable());

        const seedBtn = $('#btnSeedProducts');
        if (seedBtn) {
            seedBtn.addEventListener('click', async () => {
                const seedItems = [
                    { productId: 'PRD-RICE', name: 'Rice', category: 'Grocery', buyingPrice: 120, sellingPrice: 150, stockQty: 100, minStock: 20, barcode: '', supplier: 'Local Supplier' },
                    { productId: 'PRD-TUNA', name: 'Tin Tuna', category: 'Canned Food', buyingPrice: 160, sellingPrice: 200, stockQty: 80, minStock: 20, barcode: '', supplier: 'Island Distributors' },
                    { productId: 'PRD-NOODLES', name: 'Noodles', category: 'Dry Goods', buyingPrice: 45, sellingPrice: 60, stockQty: 200, minStock: 20, barcode: '', supplier: 'Island Distributors' },
                    { productId: 'PRD-BISCUITS', name: 'Biscuits', category: 'Snacks', buyingPrice: 90, sellingPrice: 120, stockQty: 120, minStock: 20, barcode: '', supplier: 'Local Supplier' },
                    { productId: 'PRD-SUGAR', name: 'Sugar', category: 'Grocery', buyingPrice: 170, sellingPrice: 220, stockQty: 70, minStock: 20, barcode: '', supplier: 'Wholesale Hub' },
                    { productId: 'PRD-OIL', name: 'Cooking Oil', category: 'Grocery', buyingPrice: 260, sellingPrice: 320, stockQty: 60, minStock: 20, barcode: '', supplier: 'Wholesale Hub' },
                ];

                let added = 0;
                let skipped = 0;
                for (const item of seedItems) {
                    const result = await api('/products', { method: 'POST', body: item });
                    if (result && !result.error) added++;
                    else skipped++;
                }
                await refreshAll();
                showToast('Seed complete: ' + added + ' added, ' + skipped + ' skipped');
            });
        }
    }

    function editProduct(id) {
        const p = products.find(x => x.id === id);
        if (!p) return;
        editingProductId = id;
        $('#productIdInput').value = p.productId || '';
        $('#productNameInput').value = p.name || '';
        $('#productCategoryInput').value = p.category || '';
        $('#productBuyingPriceInput').value = p.buyingPrice || 0;
        $('#productSellingPriceInput').value = p.sellingPrice || 0;
        $('#productStockQtyInput').value = p.stockQty || 0;
        $('#productMinStockInput').value = p.minStock || 20;
        $('#productBarcodeInput').value = p.barcode || '';
        $('#productSupplierInput').value = p.supplier || '';
        $('#productSubmitBtn').innerHTML = '<i class="bi bi-pencil me-1"></i>Update Product';
        $('#tab-products').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function renderProductsTable() {
        const tbody = $('#productsTableBody');
        const noMsg = $('#noProductsMsg');
        if (!tbody || !noMsg) return;

        const q = ($('#productSearch')?.value || '').toLowerCase();
        const filtered = products
            .filter(p => !q
                || (p.productId || '').toLowerCase().includes(q)
                || (p.name || '').toLowerCase().includes(q)
                || (p.category || '').toLowerCase().includes(q)
                || (p.barcode || '').toLowerCase().includes(q)
                || (p.supplier || '').toLowerCase().includes(q))
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

        tbody.innerHTML = '';
        noMsg.style.display = filtered.length ? 'none' : 'block';
        $('#productCount').textContent = products.length;

        filtered.forEach(p => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td><span class="badge bg-dark border border-gold-subtle text-gold fw-bold">${escapeHtml(p.productId || '—')}</span></td>
                <td><strong>${escapeHtml(p.name || '—')}</strong></td>
                <td>${escapeHtml(p.category || '—')}</td>
                <td class="text-danger">${formatCurrency(p.buyingPrice || 0)}</td>
                <td class="text-success">${formatCurrency(p.sellingPrice || 0)}</td>
                <td>${Number(p.stockQty || 0).toFixed(2)}</td>
                <td>${Number(p.minStock || 20).toFixed(2)}</td>
                <td>${escapeHtml(p.barcode || '—')}</td>
                <td>${escapeHtml(p.supplier || '—')}</td>
                <td class="text-center text-nowrap">
                    <button class="btn btn-sm btn-outline-gold btn-edit-product me-1" title="Edit"><i class="bi bi-pencil"></i></button>
                    <button class="btn-icon-delete" title="Delete"><i class="bi bi-trash"></i></button>
                </td>
            `;
            tr.querySelector('.btn-edit-product').addEventListener('click', () => editProduct(p.id));
            tr.querySelector('.btn-icon-delete').addEventListener('click', () => requestDelete('product', p.id));
            tbody.appendChild(tr);
        });
    }

    function renderInventoryTables() {
        const invBody = $('#inventoryTableBody');
        const noInvMsg = $('#noInventoryMsg');
        const lowBody = $('#lowStockTableBody');
        const noLowMsg = $('#noLowStockMsg');
        const invProductSel = $('#invProduct');
        if (!invBody || !lowBody || !invProductSel) return;

        invProductSel.innerHTML = '<option value="">-- Select Product --</option>';
        products.sort((a, b) => (a.name || '').localeCompare(b.name || '')).forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = `${p.productId} - ${p.name}`;
            invProductSel.appendChild(opt);
        });

        invBody.innerHTML = '';
        noInvMsg.style.display = inventoryMovements.length ? 'none' : 'block';
        inventoryMovements.forEach(mv => {
            const p = products.find(x => x.id === mv.productId);
            const tr = document.createElement('tr');
            const typeBadge = mv.movementType === 'in'
                ? '<span class="badge bg-success">Stock In</span>'
                : mv.movementType === 'out'
                    ? '<span class="badge bg-primary">Stock Out</span>'
                    : '<span class="badge bg-danger">Damaged</span>';
            tr.innerHTML = `
                <td>${escapeHtml(mv.date)}</td>
                <td>${escapeHtml(p ? `${p.productId} - ${p.name}` : 'Unknown Product')}</td>
                <td>${typeBadge}</td>
                <td>${Number(mv.qty || 0).toFixed(2)}</td>
                <td>${escapeHtml(mv.notes || '—')}</td>
            `;
            invBody.appendChild(tr);
        });

        const lowList = products.filter(p => (p.stockQty || 0) < (p.minStock || 20));
        lowBody.innerHTML = '';
        noLowMsg.style.display = lowList.length ? 'none' : 'block';
        lowList.forEach(p => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${escapeHtml(p.productId + ' - ' + p.name)}</td>
                <td class="text-danger fw-bold">${Number(p.stockQty || 0).toFixed(2)}</td>
                <td>${Number(p.minStock || 20).toFixed(2)}</td>
                <td><span class="badge bg-danger">Low Stock</span></td>
            `;
            lowBody.appendChild(tr);
        });
    }

    function initInventoryForm() {
        const form = $('#inventoryForm');
        const invDate = $('#invDate');
        if (!form || !invDate) return;
        invDate.value = todayISO();
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const body = {
                date: $('#invDate').value,
                productId: $('#invProduct').value,
                movementType: $('#invType').value,
                qty: parseFloat($('#invQty').value) || 0,
                notes: $('#invNotes').value.trim(),
            };
            if (!body.productId || !body.qty) {
                showToast('Select product and enter quantity', true);
                return;
            }
            const result = await api('/inventory/movements', { method: 'POST', body });
            if (result.error) {
                showToast(result.error, true);
                return;
            }
            form.reset();
            invDate.value = todayISO();
            showToast('Stock movement recorded');
            await refreshAll();
        });
    }

    // ---- Refresh Everything ----
    async function refreshAll() {
        await loadAllData();
        updateDashboard();
        renderSalesTable();
        renderExpensesTable();
        renderDailySummary();
        renderDebtsTable();
        renderMembersTable();
        renderViewMembersTable();
        renderProductsTable();
        renderInventoryTables();
        populateSaleProductDropdown();
        populateDebtMemberDropdown();
        if (currentRole) {
            const isAdmin = currentRole === 'admin';
            $$('.btn-icon-delete').forEach(btn => {
                btn.style.display = isAdmin ? '' : 'none';
            });
        }
    }

    // ---- Landing Page & Auth ----
    async function getAdminPin() {
        const r = await api('/settings/adminPin');
        return r.value || DEFAULT_PIN;
    }

    async function getTimeoutMinutes() {
        const r = await api('/settings/timeout');
        return r.value !== null ? parseInt(r.value) : 15;
    }

    async function getLowStockThreshold() {
        const r = await api('/settings/lowStockThreshold');
        const parsed = parseFloat(r.value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
    }

    function isLockedOut() {
        const saved = localStorage.getItem('vbos_lockout');
        if (saved) {
            const data = JSON.parse(saved);
            failedAttempts = data.attempts || 0;
            lockoutUntil = data.until || 0;
        }
        return Date.now() < lockoutUntil;
    }

    function recordFailedAttempt() {
        failedAttempts++;
        if (failedAttempts >= MAX_PIN_ATTEMPTS) {
            lockoutUntil = Date.now() + LOCKOUT_SECONDS * 1000;
        }
        localStorage.setItem('vbos_lockout', JSON.stringify({ attempts: failedAttempts, until: lockoutUntil }));
    }

    function clearLockout() {
        failedAttempts = 0;
        lockoutUntil = 0;
        localStorage.removeItem('vbos_lockout');
    }

    // ---- Session Timeout ----
    async function resetSessionTimer() {
        const minutes = await getTimeoutMinutes();
        if (!minutes || !currentRole) return;
        sessionEndTime = Date.now() + minutes * 60 * 1000;
    }

    function startSessionMonitor() {
        resetSessionTimer();
        if (sessionTimer) clearInterval(sessionTimer);
        sessionTimer = setInterval(async () => {
            const minutes = await getTimeoutMinutes();
            const countdown = $('#sessionCountdown');
            if (!minutes || !currentRole) {
                if (countdown) countdown.textContent = 'Off';
                return;
            }
            const remaining = Math.max(0, sessionEndTime - Date.now());
            if (countdown) {
                const m = Math.floor(remaining / 60000);
                const s = Math.floor((remaining % 60000) / 1000);
                countdown.textContent = m + ':' + String(s).padStart(2, '0');
            }
            if (remaining <= 0) {
                clearInterval(sessionTimer);
                sessionTimer = null;
                showToast('Session expired. Logging out...', true);
                setTimeout(() => $('#logoutBtn').click(), 1200);
            }
        }, 1000);

        // Reset timer on user activity
        ['click', 'keydown', 'touchstart', 'scroll'].forEach(evt => {
            document.addEventListener(evt, resetSessionTimer, { passive: true });
        });
    }

    function stopSessionMonitor() {
        if (sessionTimer) { clearInterval(sessionTimer); sessionTimer = null; }
    }

    function initLanding() {
        const landing = $('#landingPage');
        const mainApp = $('#mainApp');
        const loginAdmin = $('#loginAdmin');
        const loginMember = $('#loginMember');
        const adminPinBox = $('#adminPinBox');
        const memberLoginBox = $('#memberLoginBox');
        const adminPinInput = $('#adminPin');
        const memberLoginId = $('#memberLoginId');
        const memberLoginPin = $('#memberLoginPin');
        const pinSubmit = $('#pinSubmit');
        const pinCancel = $('#pinCancel');
        const memberLoginSubmit = $('#memberLoginSubmit');
        const memberLoginCancel = $('#memberLoginCancel');
        const pinError = $('#pinError');
        const memberLoginError = $('#memberLoginError');
        const pinLockout = $('#pinLockout');
        const lockoutTimerEl = $('#lockoutTimer');
        let lockoutInterval = null;

        function showLockoutTimer() {
            pinError.style.display = 'none';
            pinLockout.style.display = 'block';
            pinSubmit.disabled = true;
            adminPinInput.disabled = true;
            if (lockoutInterval) clearInterval(lockoutInterval);
            lockoutInterval = setInterval(() => {
                const remaining = Math.max(0, Math.ceil((lockoutUntil - Date.now()) / 1000));
                lockoutTimerEl.textContent = remaining;
                if (remaining <= 0) {
                    clearInterval(lockoutInterval);
                    lockoutInterval = null;
                    clearLockout();
                    pinLockout.style.display = 'none';
                    pinSubmit.disabled = false;
                    adminPinInput.disabled = false;
                    adminPinInput.focus();
                }
            }, 500);
        }

        async function enterApp(role, member) {
            currentRole = role;
            currentMemberId = member?.memberId || null;
            landing.classList.add('d-none');
            mainApp.classList.remove('d-none');
            applyRole();
            await refreshAll();
            if (role === 'admin') startSessionMonitor();
        }

        loginAdmin.addEventListener('click', () => {
            adminPinBox.style.display = 'block';
            loginAdmin.style.display = 'none';
            loginMember.style.display = 'none';
            adminPinInput.value = '';
            pinError.style.display = 'none';
            pinLockout.style.display = 'none';
            // Check existing lockout
            if (isLockedOut()) {
                showLockoutTimer();
            } else {
                adminPinInput.focus();
            }
        });

        pinSubmit.addEventListener('click', async () => {
            if (isLockedOut()) { showLockoutTimer(); return; }
            const pinCheck = await api('/auth/verify', { method: 'POST', body: { pin: adminPinInput.value } });
            if (pinCheck.valid) {
                clearLockout();
                enterApp('admin', null);
            } else {
                recordFailedAttempt();
                if (isLockedOut()) {
                    showLockoutTimer();
                } else {
                    pinError.style.display = 'block';
                    pinError.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>Incorrect PIN (' + (MAX_PIN_ATTEMPTS - failedAttempts) + ' attempts left)';
                }
                adminPinInput.value = '';
                adminPinInput.focus();
            }
        });

        adminPinInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') pinSubmit.click();
        });

        pinCancel.addEventListener('click', () => {
            adminPinBox.style.display = 'none';
            loginAdmin.style.display = '';
            loginMember.style.display = '';
            pinError.style.display = 'none';
        });

        loginMember.addEventListener('click', () => {
            memberLoginBox.style.display = 'block';
            loginAdmin.style.display = 'none';
            loginMember.style.display = 'none';
            memberLoginId.value = '';
            memberLoginPin.value = '';
            memberLoginError.style.display = 'none';
            memberLoginId.focus();
        });

        memberLoginSubmit.addEventListener('click', async () => {
            const memberId = memberLoginId.value.trim();
            const pin = memberLoginPin.value.trim();
            if (!memberId || !pin) {
                memberLoginError.style.display = 'block';
                return;
            }
            const result = await api('/auth/member-login', { method: 'POST', body: { memberId, pin } });
            if (result.valid) {
                memberLoginError.style.display = 'none';
                enterApp('member', result.member || null);
            } else {
                memberLoginError.style.display = 'block';
                memberLoginPin.value = '';
                memberLoginPin.focus();
            }
        });

        memberLoginPin.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') memberLoginSubmit.click();
        });

        memberLoginCancel.addEventListener('click', () => {
            memberLoginBox.style.display = 'none';
            loginAdmin.style.display = '';
            loginMember.style.display = '';
            memberLoginError.style.display = 'none';
        });

        $('#logoutBtn').addEventListener('click', () => {
            currentRole = null;
            currentMemberId = null;
            stopSessionMonitor();
            mainApp.classList.add('d-none');
            landing.classList.remove('d-none');
            adminPinBox.style.display = 'none';
            memberLoginBox.style.display = 'none';
            loginAdmin.style.display = '';
            loginMember.style.display = '';
            history.replaceState(null, '', location.pathname);
        });
    }

    // ---- Hash-Based Routing ----
    const TAB_ROUTES = {
        'record-sale': { btn: '#tab-btn-sales', admin: true },
        'record-expense': { btn: '#tab-btn-expenses', admin: true },
        'sales': { btn: '#tab-btn-history', admin: false },
        'expenses': { btn: '#tab-btn-expense-history', admin: false },
        'summary': { btn: '#tab-btn-daily-summary', admin: false },
        'debts': { btn: '#tab-btn-debts', admin: false },
        'members': { btn: '#tab-btn-view-members', admin: false },
        'manage-members': { btn: '#tab-btn-members', admin: true },
        'products': { btn: '#tab-btn-products', admin: true },
        'inventory': { btn: '#tab-btn-inventory', admin: true },
        'report': { btn: '#tab-btn-report', admin: false },
        'security': { btn: '#tab-btn-security', admin: true },
    };

    function getRouteFromBtn(btnId) {
        for (const [route, cfg] of Object.entries(TAB_ROUTES)) {
            if (cfg.btn === '#' + btnId) return route;
        }
        return null;
    }

    function navigateToHash(hash) {
        const route = (hash || '').replace('#', '');
        const cfg = TAB_ROUTES[route];
        if (!cfg) return false;
        if (cfg.admin && currentRole !== 'admin') return false;
        const btn = $(cfg.btn);
        if (!btn) return false;
        const bsTab = new bootstrap.Tab(btn);
        bsTab.show();
        return true;
    }

    function syncHashFromTab() {
        // Listen to Bootstrap tab show events and update hash
        const tabContainer = $('#mainTabs');
        if (!tabContainer) return;
        tabContainer.addEventListener('shown.bs.tab', (e) => {
            const btnId = e.target.id;
            const route = getRouteFromBtn(btnId);
            if (route && location.hash !== '#' + route) {
                history.pushState(null, '', '#' + route);
            }
        });
    }

    function initRouter() {
        syncHashFromTab();
        window.addEventListener('popstate', () => {
            if (currentRole) navigateToHash(location.hash);
        });
    }

    // ---- Role-Based Visibility ----
    function applyRole() {
        const isAdmin = currentRole === 'admin';
        const roleLabel = $('#roleLabel');
        roleLabel.textContent = isAdmin ? 'Admin' : 'Member';
        roleLabel.className = 'badge ' + (isAdmin ? 'bg-gold' : 'bg-secondary-subtle');

        // Show/hide admin-only tab nav items
        $$('.nav-item[data-role="admin"]').forEach(item => {
            item.style.display = isAdmin ? '' : 'none';
        });
        $$('[data-role="member"]').forEach(item => {
            item.style.display = isAdmin ? 'none' : '';
        });

        // Show/hide delete buttons and mark-as-paid buttons
        $$('.btn-icon-delete').forEach(btn => {
            btn.style.display = isAdmin ? '' : 'none';
        });
        $$('.btn-mark-paid').forEach(btn => {
            btn.style.display = isAdmin ? '' : 'none';
        });

        // Activate the correct first tab (or from hash)
        const tabList = $('#mainTabs');
        const hashNavigated = location.hash && navigateToHash(location.hash);
        if (!hashNavigated) {
            if (!isAdmin) {
                const firstVisibleLink = tabList.querySelector('.nav-item:not([data-role="admin"]) .nav-link');
                if (firstVisibleLink) {
                    const bsTab = new bootstrap.Tab(firstVisibleLink);
                    bsTab.show();
                }
            } else {
                const adminFirstLink = tabList.querySelector('#tab-btn-sales');
                if (adminFirstLink) {
                    const bsTab = new bootstrap.Tab(adminFirstLink);
                    bsTab.show();
                }
            }
        }
    }

    // ---- Init ----
    function initChangePinForm() {
        const form = $('#changePinForm');
        if (!form) return;
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const current = $('#currentPin').value;
            const newPin = $('#newPin').value;
            const confirm = $('#confirmNewPin').value;

            const pinCheck = await api('/auth/verify', { method: 'POST', body: { pin: current } });
            if (!pinCheck.valid) {
                showToast('Current PIN is incorrect', true); return;
            }
            if (newPin.length < 4) {
                showToast('New PIN must be at least 4 digits', true); return;
            }
            if (!/^\d+$/.test(newPin)) {
                showToast('PIN must contain only numbers', true); return;
            }
            if (newPin !== confirm) {
                showToast('New PINs do not match', true); return;
            }
            if (newPin === current) {
                showToast('New PIN must be different from current', true); return;
            }

            await api('/auth/pin', { method: 'PUT', body: { currentPin: current, newPin } });
            form.reset();
            showToast('Admin PIN updated successfully!');
        });
    }

    function initMemberChangePinForm() {
        const form = $('#memberChangePinForm');
        if (!form) return;
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!currentMemberId) {
                showToast('Member session not found. Please login again.', true);
                return;
            }
            const currentPin = $('#memberCurrentPin').value.trim();
            const newPin = $('#memberNewPin').value.trim();
            const confirmPin = $('#memberConfirmPin').value.trim();
            if (!/^\d{4,8}$/.test(newPin)) {
                showToast('New PIN must be 4-8 digits', true);
                return;
            }
            if (newPin !== confirmPin) {
                showToast('New PINs do not match', true);
                return;
            }
            const result = await api('/auth/member-pin', {
                method: 'PUT',
                body: { memberId: currentMemberId, currentPin, newPin }
            });
            if (result.error) {
                showToast(result.error, true);
                return;
            }
            form.reset();
            showToast('Your PIN was updated successfully');
        });
    }

    function initTimeoutSettings() {
        const sel = $('#timeoutSelect');
        const btn = $('#btnSaveTimeout');
        if (!sel || !btn) return;
        getTimeoutMinutes().then(v => { sel.value = String(v); });
        btn.addEventListener('click', async () => {
            await api('/settings/timeout', { method: 'PUT', body: { value: sel.value } });
            await resetSessionTimer();
            showToast('Timeout set to ' + (sel.value === '0' ? 'Never' : sel.value + ' minutes'));
        });
    }

    function initLowStockSettings() {
        const input = $('#lowStockThreshold');
        const btn = $('#btnSaveLowStockThreshold');
        if (!input || !btn) return;

        getLowStockThreshold().then(v => {
            lowStockThresholdKg = v;
            input.value = String(v);
            updateDashboard();
        });

        btn.addEventListener('click', async () => {
            const val = parseFloat(input.value);
            if (!Number.isFinite(val) || val <= 0) {
                showToast('Enter a valid threshold in kg', true);
                return;
            }
            lowStockThresholdKg = val;
            await api('/settings/lowStockThreshold', { method: 'PUT', body: { value: String(val) } });
            updateDashboard();
            showToast('Low stock threshold set to ' + val + ' kg');
        });
    }

    async function init() {
        bsToast = new bootstrap.Toast($('#toast'), { delay: 2500 });
        try { await loadAllData(); } catch (e) { console.error('Failed to load data:', e); }
        initLanding();
        initDeleteModal();
        initSaleForm();
        initExpenseForm();
        initFilter();
        initDebtForm();
        initMemberForm();
        initProductForm();
        initInventoryForm();
        initReport();
        initChangePinForm();
        initMemberChangePinForm();
        initTimeoutSettings();
        initLowStockSettings();
        initRouter();
        // View Members search
        const viewSearch = $('#viewMemberSearch');
        if (viewSearch) viewSearch.addEventListener('input', () => renderViewMembersTable());
        refreshAll();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
