import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

export type HandoffContext = {temporary:boolean; blocked:boolean; list:string|null};
type SessionRow = {room:string; previous:string|null; phase:string; list_id:string|null; temporary:number; blocked:number};

// Only room ownership, privacy flags and a selected list ID survive a move.
// The old device's transcripts, staged writes and temporary dialogue stay behind.
export class PersonalHandoff {
  private readonly db:DatabaseSync;
  private readonly known=new Set<string>();
  private readonly running=new Map<string,number>();

  constructor(directory:string, private readonly owner:string) {
    this.db=new DatabaseSync(join(directory,'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_handoff_room(
        owner TEXT NOT NULL, room TEXT NOT NULL, previous TEXT, phase TEXT NOT NULL,
        list_id TEXT, temporary INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner,room), UNIQUE(owner,previous))`);
    for(const row of this.db.prepare("SELECT room FROM personal_handoff_room WHERE owner=?").all(owner))this.known.add(String(row.room));
  }

  private row(room:string) {
    return this.db.prepare('SELECT * FROM personal_handoff_room WHERE owner=? AND room=?')
      .get(this.owner,room) as SessionRow|undefined;
  }
  private context(row:SessionRow):HandoffContext {
    return {temporary:!!row.temporary,blocked:!!row.blocked,list:row.temporary?null:row.list_id};
  }
  openRooms() {
    const rows=this.db.prepare("SELECT * FROM personal_handoff_room WHERE owner=? AND phase='open'").all(this.owner) as SessionRow[];
    return rows.map(row=>({room:row.room,context:this.context(row)}));
  }
  enrolled(room:string) {return this.known.has(room);}
  fenced(room:string) {
    if(!this.known.has(room))return false;
    const row=this.row(room);
    return !!row && row.phase!=='open';
  }

  open(room:string,previous:string|null):{initial:boolean;context:HandoffContext}|false {
    const current=this.row(room);
    if(current) return current.phase==='open' && current.previous===previous ? {initial:false,context:this.context(current)} : false;
    const old=previous && this.row(previous);
    if(previous && (!old || old.phase!=='retired')) return false;
    const context=old ? this.context(old) : {temporary:false,blocked:false,list:null};
    const change=this.db.prepare(`INSERT INTO personal_handoff_room(owner,room,previous,phase,list_id,temporary,blocked)
      VALUES(?,?,?,'open',?,?,?) ON CONFLICT DO NOTHING`).run(this.owner,room,previous,context.list,+context.temporary,+context.blocked);
    if(!change.changes)return false;
    this.known.add(room);
    return {initial:true,context};
  }

  save(room:string,state:HandoffContext) {
    if(!this.known.has(room))return;
    this.db.prepare(`UPDATE personal_handoff_room SET temporary=?,blocked=?,list_id=? WHERE owner=? AND room=? AND phase='open'`)
      .run(+state.temporary,+state.blocked,state.temporary?null:state.list,this.owner,room);
  }
  startDrain(room:string) {
    return this.db.prepare("UPDATE personal_handoff_room SET phase='draining' WHERE owner=? AND room=? AND phase='open'")
      .run(this.owner,room).changes>0;
  }
  enter(room:string) {
    if(this.fenced(room))return false;
    this.running.set(room,(this.running.get(room)??0)+1);
    return true;
  }
  leave(room:string) {
    const count=this.running.get(room)??0;
    if(count<=1)this.running.delete(room);
    else this.running.set(room,count-1);
  }
  finishDrain(room:string):'missing'|'draining'|'retired' {
    const row=this.row(room);
    if(!row)return 'missing';
    if(row.phase==='retired')return 'retired';
    if(row.phase!=='draining'||this.running.has(room))return 'draining';
    this.db.prepare("UPDATE personal_handoff_room SET phase='retired' WHERE owner=? AND room=? AND phase='draining'").run(this.owner,room);
    return 'retired';
  }
}
