import type { Pool } from 'pg';
import { ApiError } from '../http.js';

// Conditional upsert serializes only requests from the same actor. A refused
// request neither increments the counter nor extends the current window.
export async function reserveQuestion(pool: Pool, actor: string) {
  const result = await pool.query(
    `INSERT INTO support_limits AS current_window (actor_id, resets_at, used)
     VALUES ($1, statement_timestamp() + interval '1 minute', 1)
     ON CONFLICT (actor_id) DO UPDATE SET
       resets_at = CASE WHEN current_window.resets_at <= statement_timestamp()
                        THEN excluded.resets_at ELSE current_window.resets_at END,
       used = CASE WHEN current_window.resets_at <= statement_timestamp()
                   THEN 1 ELSE current_window.used + 1 END
     WHERE current_window.resets_at <= statement_timestamp() OR current_window.used < 60`,
    [actor],
  );
  if (!result.rowCount)
    throw new ApiError(429, 'RATE_LIMITED', 'Support allows 60 questions per minute');
}
