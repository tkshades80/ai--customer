import { randomUUID } from 'node:crypto';

export const hunterGrades = ['A', 'B', 'C'];

export function validateHunterGrades(value) {
  if (
    !Array.isArray(value) ||
    value.length > hunterGrades.length ||
    value.some((grade) => !hunterGrades.includes(grade))
  )
    throw Object.assign(new Error('自动补查适用评级请选择 A、B 或 C'), { status: 400 });
  return hunterGrades.filter((grade) => value.includes(grade));
}

export class AcquisitionHunterDispatch {
  constructor(db, scope) {
    this.db = db;
    this.scope = scope;
    db.exec(`CREATE TABLE IF NOT EXISTS acquisition_hunter_dispatch(
      scope TEXT NOT NULL, acquisition_id TEXT NOT NULL, record_id TEXT NOT NULL,
      hunter_id TEXT NOT NULL, domain TEXT NOT NULL, state TEXT NOT NULL, message TEXT, connection_id TEXT,
      PRIMARY KEY(scope,acquisition_id,record_id)
    );
    CREATE INDEX IF NOT EXISTS acquisition_hunter_pending ON acquisition_hunter_dispatch(scope,state);`);
    if (
      !db
        .prepare('PRAGMA table_info(acquisition_hunter_dispatch)')
        .all()
        .some(({ name }) => name === 'connection_id')
    )
      db.exec('ALTER TABLE acquisition_hunter_dispatch ADD COLUMN connection_id TEXT');
  }

  capture({ id, input }, row, connectionId) {
    if (!input.hunter_grades?.length || row.result !== 'inserted' || !row.record_id) return;
    let message;
    if (
      !row.handoff?.identity_verified ||
      !row.domain ||
      !row.assessment?.grade ||
      ['待核实', '暂不开发'].includes(row.assessment.status)
    )
      message = '官网归属或评级尚未确认';
    else if (!input.hunter_grades.includes(row.assessment.grade))
      message = '评级不在本任务补查范围';
    this.db
      .prepare(
        `INSERT OR IGNORE INTO acquisition_hunter_dispatch
      (scope,acquisition_id,record_id,hunter_id,domain,state,message,connection_id) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        this.scope,
        id,
        row.record_id,
        randomUUID(),
        row.domain || '',
        message ? 'skipped' : 'pending',
        message || null,
        message ? null : connectionId() || '',
      );
  }

  forJob(id) {
    return this.db
      .prepare(
        `SELECT record_id, hunter_id, state, message FROM acquisition_hunter_dispatch
      WHERE scope=? AND acquisition_id=?`,
      )
      .all(this.scope, id);
  }

  dispatch(submit) {
    const pending = this.db
      .prepare(
        `SELECT * FROM acquisition_hunter_dispatch
      WHERE scope=? AND state='pending' ORDER BY rowid LIMIT 12`,
      )
      .all(this.scope);
    const save = this.db.prepare(`UPDATE acquisition_hunter_dispatch SET state=?,message=?
      WHERE scope=? AND acquisition_id=? AND record_id=? AND state='pending'`);
    for (const item of pending) {
      let state = 'queued';
      let message;
      try {
        message = submit(item);
        if (message) state = 'skipped';
      } catch (error) {
        state = 'failed';
        message = error.status ? error.message : '暂时无法安排联系人补查，请在客户库重试';
      }
      save.run(state, message || null, this.scope, item.acquisition_id, item.record_id);
    }
  }
}
