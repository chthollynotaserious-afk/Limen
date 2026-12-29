import {lifeAsset} from '../paths.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';

export const DEFAULT_SHOP_CATALOGUE_PATH = lifeAsset('shop.catalogue.json');
export const DEFAULT_INITIAL_VIRTUAL_BALANCE = 100;

const REAL_PAYMENT_KEYS = [
  'paymentMethod',
  'cardNumber',
  'cvv',
  'bankAccount',
  'iban',
  'checkoutUrl',
  'checkoutSession',
  'stripeToken',
  'paypalOrder',
  'alipayOrder',
  'wechatPayOrder',
  'billingAddress',
  'paymentCredentials',
];

/**
 * Load the simulated shop catalogue JSON and guarantee virtual-only markers.
 */
export function loadShopCatalogue(cataloguePath = DEFAULT_SHOP_CATALOGUE_PATH) {
  const raw = fs.readFileSync(cataloguePath, 'utf8');
  const parsed = JSON.parse(raw);
  const items = Array.isArray(parsed.items)
    ? parsed.items.map((item) => ({
        ...item,
        unitPrice: Math.max(0, Math.round(Number(item.unitPrice) || 0)),
        defaultQuantity: Math.max(1, Math.round(Number(item.defaultQuantity) || 1)),
        simulated: true,
        realMonetaryValue: false,
      }))
    : [];
  return {
    catalogueId: String(parsed.catalogueId || 'denia_virtual_shop_v1'),
    currency: 'virtual_credits',
    simulated: true,
    realMonetaryValue: false,
    items,
  };
}

/**
 * Reject any real-world payment, checkout session, bank credential, or fiat currency attempt.
 */
export function assertSimulatedOnlyPayment(request = {}) {
  if (!request || typeof request !== 'object') {
    return { ok: true };
  }
  if (
    request.isRealPayment === true ||
    request.simulated === false ||
    request.realMoney === true ||
    request.externalOrder === true
  ) {
    return {
      ok: false,
      code: 'REAL_PAYMENT_FORBIDDEN',
      simulated: true,
      realMonetaryValue: false,
      error: 'Simulated virtual credits only; real-world payment or external e-commerce ordering is forbidden',
    };
  }
  for (const key of REAL_PAYMENT_KEYS) {
    const val = request[key];
    if (val !== undefined && val !== null && val !== false && val !== '') {
      return {
        ok: false,
        code: 'REAL_PAYMENT_FORBIDDEN',
        simulated: true,
        realMonetaryValue: false,
        error: `Real payment field "${key}" is strictly forbidden in simulated economy`,
      };
    }
  }
  if (request.currency !== undefined && request.currency !== null && request.currency !== '') {
    const normCurrency = String(request.currency).trim().toLowerCase();
    if (normCurrency !== 'virtual_credits' && normCurrency !== 'virtual') {
      return {
        ok: false,
        code: 'REAL_PAYMENT_FORBIDDEN',
        simulated: true,
        realMonetaryValue: false,
        error: `Non-virtual currency "${request.currency}" is forbidden in simulated economy`,
      };
    }
  }
  return { ok: true };
}

/**
 * Create the SQLite-backed virtual economy engine for LifeSim Stage 5.
 * Zero real-money transactions, zero real checkout sessions, zero background LLM calls.
 */
export function createVirtualEconomy({
  db,
  catalogue = null,
  cataloguePath = DEFAULT_SHOP_CATALOGUE_PATH,
  initialBalance = DEFAULT_INITIAL_VIRTUAL_BALANCE,
  now = Date.now,
} = {}) {
  if (!db) {
    throw new Error('createVirtualEconomy requires an open SQLite db');
  }

  const shop = catalogue
    ? {
        catalogueId: String(catalogue.catalogueId || 'denia_virtual_shop_v1'),
        currency: 'virtual_credits',
        simulated: true,
        realMonetaryValue: false,
        items: (catalogue.items || []).map((item) => ({
          ...item,
          unitPrice: Math.max(0, Math.round(Number(item.unitPrice) || 0)),
          defaultQuantity: Math.max(1, Math.round(Number(item.defaultQuantity) || 1)),
          simulated: true,
          realMonetaryValue: false,
        })),
      }
    : loadShopCatalogue(cataloguePath);

  const itemById = new Map(shop.items.map((it) => [it.itemId, it]));

  const initIso = new Date(Number(now())).toISOString();
  const safeInitial = Math.max(0, Math.round(Number(initialBalance ?? DEFAULT_INITIAL_VIRTUAL_BALANCE)));
  db.prepare(`
    INSERT OR IGNORE INTO virtual_wallet (id, balance, currency, simulated, updated_at)
    VALUES (1, ?, 'virtual_credits', 1, ?)
  `).run(safeInitial, initIso);

  let savepointSeq = 0;

  function withSavepoint(fn) {
    savepointSeq += 1;
    const spName = `sp_econ_${savepointSeq}`;
    db.exec(`SAVEPOINT ${spName}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      } catch {}
      throw err;
    }
  }

  function getBalance() {
    const row = db
      .prepare('SELECT balance, currency, simulated, updated_at FROM virtual_wallet WHERE id = 1')
      .get();
    return {
      balance: Number(row?.balance ?? 0),
      currency: 'virtual_credits',
      simulated: true,
      realMonetaryValue: false,
      updatedAt: row?.updated_at || new Date(Number(now())).toISOString(),
    };
  }

  function browseCatalogue({ category = null } = {}) {
    const filtered = category
      ? shop.items.filter((it) => it.category === category)
      : shop.items;
    return {
      catalogueId: shop.catalogueId,
      currency: 'virtual_credits',
      simulated: true,
      realMonetaryValue: false,
      items: filtered.map((it) => ({ ...it })),
    };
  }

  function purchaseItem({
    itemId,
    quantity = 1,
    txId = '',
    currency = 'virtual_credits',
    paymentAttempt = null,
    ...rest
  } = {}) {
    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const resolvedTxId =
      String(txId || '').trim() ||
      `tx_pur_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;

    // Validate both top-level fields and nested paymentAttempt independently so default currency never masks fiat currency.
    let payCheck = assertSimulatedOnlyPayment({ ...rest, currency });
    if (payCheck.ok && paymentAttempt && typeof paymentAttempt === 'object') {
      payCheck = assertSimulatedOnlyPayment(paymentAttempt);
    }

    if (!payCheck.ok) {
      return withSavepoint(() => {
        const wallet = db.prepare('SELECT balance FROM virtual_wallet WHERE id = 1').get();
        const currentBalance = Number(wallet?.balance ?? 0);
        const item = itemById.get(itemId) || null;
        db.prepare(`
          INSERT OR IGNORE INTO virtual_transactions (
            tx_id, tx_type, item_id, item_name, category, quantity, unit_price,
            total_cost, balance_after, simulated, status, reason, created_at
          ) VALUES (?, 'blocked_real_payment', ?, ?, ?, 0, 0, 0, ?, 1, 'blocked_real_payment', ?, ?)
        `).run(
          resolvedTxId,
          itemId || null,
          item?.name || null,
          item?.category || null,
          currentBalance,
          payCheck.error,
          nowIso,
        );
        db.prepare(`
          INSERT OR IGNORE INTO life_events (
            event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
          ) VALUES (?, 'real_payment_blocked', NULL, NULL, ?, 0, ?)
        `).run(
          `evt_${resolvedTxId}`,
          JSON.stringify({
            txId: resolvedTxId,
            itemId: itemId || null,
            simulated: true,
            realMonetaryValue: false,
            error: payCheck.error,
          }),
          nowIso,
        );
        return {
          ok: false,
          code: 'REAL_PAYMENT_FORBIDDEN',
          simulated: true,
          realMonetaryValue: false,
          txId: resolvedTxId,
          balance: currentBalance,
          error: payCheck.error,
        };
      });
    }

    return withSavepoint(() => {
      const existingTx = db
        .prepare('SELECT tx_id, status, balance_after FROM virtual_transactions WHERE tx_id = ?')
        .get(resolvedTxId);
      if (existingTx) {
        return {
          ok: true,
          deduplicated: true,
          simulated: true,
          realMonetaryValue: false,
          txId: resolvedTxId,
          status: existingTx.status,
          balanceAfter: Number(existingTx.balance_after),
        };
      }

      const item = itemById.get(itemId);
      if (!item) {
        return {
          ok: false,
          code: 'UNKNOWN_ITEM',
          simulated: true,
          realMonetaryValue: false,
          error: `Unknown catalogue item: ${itemId}`,
        };
      }

      const qtyNum = Number(quantity);
      if (!Number.isInteger(qtyNum) || qtyNum < 1) {
        return {
          ok: false,
          code: 'INVALID_QUANTITY',
          simulated: true,
          realMonetaryValue: false,
          error: `Invalid purchase quantity: ${quantity}`,
        };
      }

      const wallet = db.prepare('SELECT balance FROM virtual_wallet WHERE id = 1').get();
      const currentBalance = Number(wallet?.balance ?? 0);
      const totalCost = item.unitPrice * qtyNum;

      if (currentBalance < totalCost) {
        db.prepare(`
          INSERT INTO virtual_transactions (
            tx_id, tx_type, item_id, item_name, category, quantity, unit_price,
            total_cost, balance_after, simulated, status, reason, created_at
          ) VALUES (?, 'purchase', ?, ?, ?, ?, ?, ?, ?, 1, 'rejected_insufficient_balance', ?, ?)
        `).run(
          resolvedTxId,
          item.itemId,
          item.name,
          item.category,
          qtyNum,
          item.unitPrice,
          totalCost,
          currentBalance,
          `Insufficient virtual balance: have ${currentBalance}, need ${totalCost}`,
          nowIso,
        );
        return {
          ok: false,
          code: 'INSUFFICIENT_VIRTUAL_BALANCE',
          simulated: true,
          realMonetaryValue: false,
          txId: resolvedTxId,
          balance: currentBalance,
          required: totalCost,
          error: `Insufficient virtual balance: have ${currentBalance}, need ${totalCost}`,
        };
      }

      const balanceAfter = currentBalance - totalCost;
      db.prepare('UPDATE virtual_wallet SET balance = ?, updated_at = ? WHERE id = 1').run(
        balanceAfter,
        nowIso,
      );

      const addedQty = qtyNum * item.defaultQuantity;
      db.prepare(`
        INSERT INTO inventory (item_id, name, category, quantity, simulated, updated_at)
        VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT (item_id) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          quantity = inventory.quantity + excluded.quantity,
          simulated = 1,
          updated_at = excluded.updated_at
      `).run(item.itemId, item.name, item.category, addedQty, nowIso);

      const invRow = db.prepare('SELECT quantity FROM inventory WHERE item_id = ?').get(item.itemId);
      const inventoryQuantity = Number(invRow?.quantity ?? addedQty);

      db.prepare(`
        INSERT INTO virtual_transactions (
          tx_id, tx_type, item_id, item_name, category, quantity, unit_price,
          total_cost, balance_after, simulated, status, reason, created_at
        ) VALUES (?, 'purchase', ?, ?, ?, ?, ?, ?, ?, 1, 'completed', 'simulated_purchase', ?)
      `).run(
        resolvedTxId,
        item.itemId,
        item.name,
        item.category,
        qtyNum,
        item.unitPrice,
        totalCost,
        balanceAfter,
        nowIso,
      );

      db.prepare(`
        INSERT OR IGNORE INTO life_events (
          event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
        ) VALUES (?, 'virtual_purchase', NULL, NULL, ?, 0, ?)
      `).run(
        `evt_${resolvedTxId}`,
        JSON.stringify({
          simulated: true,
          realMonetaryValue: false,
          txId: resolvedTxId,
          itemId: item.itemId,
          quantity: addedQty,
          totalCost,
          balanceAfter,
        }),
        nowIso,
      );

      return {
        ok: true,
        deduplicated: false,
        simulated: true,
        realMonetaryValue: false,
        txId: resolvedTxId,
        itemId: item.itemId,
        itemName: item.name,
        category: item.category,
        quantityAdded: addedQty,
        totalCost,
        balanceAfter,
        inventoryQuantity,
      };
    });
  }

  function grantAllowance({ amount, reason = 'virtual_allowance', txId = '', ...rest } = {}) {
    const payCheck = assertSimulatedOnlyPayment(rest);
    if (!payCheck.ok) {
      return payCheck;
    }
    const amt = Number(amount);
    if (!Number.isInteger(amt) || amt < 1) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        simulated: true,
        realMonetaryValue: false,
        error: `Invalid allowance amount: ${amount}`,
      };
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const resolvedTxId =
      String(txId || '').trim() ||
      `tx_grant_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;

    return withSavepoint(() => {
      const existingTx = db
        .prepare('SELECT tx_id, status, balance_after FROM virtual_transactions WHERE tx_id = ?')
        .get(resolvedTxId);
      if (existingTx) {
        return {
          ok: true,
          deduplicated: true,
          simulated: true,
          realMonetaryValue: false,
          txId: resolvedTxId,
          status: existingTx.status,
          balanceAfter: Number(existingTx.balance_after),
        };
      }

      const wallet = db.prepare('SELECT balance FROM virtual_wallet WHERE id = 1').get();
      const currentBalance = Number(wallet?.balance ?? 0);
      const balanceAfter = currentBalance + amt;

      db.prepare('UPDATE virtual_wallet SET balance = ?, updated_at = ? WHERE id = 1').run(
        balanceAfter,
        nowIso,
      );

      db.prepare(`
        INSERT INTO virtual_transactions (
          tx_id, tx_type, item_id, item_name, category, quantity, unit_price,
          total_cost, balance_after, simulated, status, reason, created_at
        ) VALUES (?, 'credit_grant', NULL, NULL, 'credit', ?, 1, 0, ?, 1, 'completed', ?, ?)
      `).run(resolvedTxId, amt, balanceAfter, String(reason || 'virtual_allowance'), nowIso);

      return {
        ok: true,
        deduplicated: false,
        simulated: true,
        realMonetaryValue: false,
        txId: resolvedTxId,
        amountAdded: amt,
        balanceAfter,
      };
    });
  }

  function getTransactions({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
    const rows = db
      .prepare(`
        SELECT tx_id, tx_type, item_id, item_name, category, quantity, unit_price,
               total_cost, balance_after, simulated, status, reason, created_at
        FROM virtual_transactions
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `)
      .all(safeLimit);
    return rows.map((r) => ({
      txId: r.tx_id,
      txType: r.tx_type,
      itemId: r.item_id,
      itemName: r.item_name,
      category: r.category,
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      totalCost: Number(r.total_cost),
      balanceAfter: Number(r.balance_after),
      simulated: true,
      realMonetaryValue: false,
      status: r.status,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  function chooseAutonomousRestock({ inventoryMap } = {}) {
    const foodQty = Number(inventoryMap?.basic_ingredients?.quantity ?? 0);
    const snackQty = Number(inventoryMap?.light_snacks?.quantity ?? 0);
    const drinkQty = Number(inventoryMap?.drinking_water_tea?.quantity ?? 0);
    const wallet = getBalance();

    let candidateId = null;
    let reason = '';
    if (foodQty <= 2) {
      candidateId = 'basic_ingredients';
      reason = `food_low:${foodQty}`;
    } else if (snackQty <= 0) {
      candidateId = 'light_snacks';
      reason = `snack_low:${snackQty}`;
    } else if (drinkQty <= 4) {
      candidateId = 'drinking_water_tea';
      reason = `drink_low:${drinkQty}`;
    }

    if (!candidateId) {
      return { shouldRestock: false };
    }
    const item = itemById.get(candidateId);
    if (!item || wallet.balance < item.unitPrice) {
      return { shouldRestock: false };
    }
    return {
      shouldRestock: true,
      itemId: item.itemId,
      quantity: 1,
      unitPrice: item.unitPrice,
      reason,
      simulated: true,
    };
  }

  return {
    catalogue: shop,
    getBalance,
    browseCatalogue,
    purchaseItem,
    grantAllowance,
    getTransactions,
    chooseAutonomousRestock,
  };
}
