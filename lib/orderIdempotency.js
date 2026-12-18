import pool from './db';

let tableReadyPromise = null;

export async function ensureOrderIdempotencyTable() {
  if (!tableReadyPromise) {
    tableReadyPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS pos_order_idempotency (
        client_order_id VARCHAR(128) PRIMARY KEY,
        status VARCHAR(32) NOT NULL DEFAULT 'processing',
        woo_order_id VARCHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_status_updated (status, updated_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `).catch((error) => {
      tableReadyPromise = null;
      throw error;
    });
  }

  await tableReadyPromise;
}

export async function claimOrder(clientOrderId) {
  await ensureOrderIdempotencyTable();

  const id = String(clientOrderId).slice(0, 128);
  const [result] = await pool.query(
    `INSERT IGNORE INTO pos_order_idempotency (client_order_id, status)
     VALUES (?, 'processing')`,
    [id]
  );

  const [rows] = await pool.query(
    `SELECT client_order_id, status, woo_order_id, updated_at
     FROM pos_order_idempotency
     WHERE client_order_id = ?
     LIMIT 1`,
    [id]
  );

  const row = rows[0];
  if (!row) throw new Error('Idempotency record kon niet worden aangemaakt.');
  if (row.status === 'archived') return { claimed: false, processing: false, completed: false, archived: true, wooOrderId: null };

  // A failed/crashed request must not block the POS queue indefinitely.
  // Keep the lease longer than the browser's 120-second checkout timeout so
  // a slow but still-running request cannot be claimed by a second terminal.
  const stale = row.status === 'processing' &&
    Date.now() - new Date(row.updated_at).getTime() > 120 * 1000;

  if (row.status === 'processing' && result.affectedRows === 0 && !stale) {
    return { claimed: false, processing: true, completed: false, wooOrderId: null };
  }

  if (row.status === 'completed' && row.woo_order_id) {
    return { claimed: false, processing: false, completed: true, wooOrderId: row.woo_order_id };
  }

  if (stale) {
    // Reclaim a stale lock atomically. Without the updated_at predicate, two
    // simultaneous retries could both take over the same abandoned order.
    const [reclaimResult] = await pool.query(
      `UPDATE pos_order_idempotency
       SET status = 'processing', woo_order_id = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE client_order_id = ?
         AND status = 'processing'
         AND updated_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 120 SECOND)`,
      [id]
    );

    if (reclaimResult.affectedRows === 0) {
      const [latestRows] = await pool.query(
        `SELECT status, woo_order_id FROM pos_order_idempotency WHERE client_order_id = ? LIMIT 1`,
        [id]
      );
      const latest = latestRows[0];
      if (latest?.status === 'completed' && latest.woo_order_id) {
        return { claimed: false, processing: false, completed: true, wooOrderId: latest.woo_order_id };
      }
      return { claimed: false, processing: true, completed: false, wooOrderId: null };
    }
  }

  return { claimed: true, processing: false, completed: false, wooOrderId: null };
}

export async function completeOrder(clientOrderId, wooOrderId) {
  await ensureOrderIdempotencyTable();
  await pool.query(
    `UPDATE pos_order_idempotency
     SET status = 'completed', woo_order_id = ?
     WHERE client_order_id = ?`,
    [String(wooOrderId), String(clientOrderId).slice(0, 128)]
  );
}

export async function releaseOrder(clientOrderId) {
  await ensureOrderIdempotencyTable();
  await pool.query(
    `DELETE FROM pos_order_idempotency
     WHERE client_order_id = ? AND status = 'processing'`,
    [String(clientOrderId).slice(0, 128)]
  );
}