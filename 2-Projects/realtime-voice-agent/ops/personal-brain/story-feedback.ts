import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clampTrait, DAILY_ORGANIC_CAP, TRAIT_LABELS, traitStore } from './p003/trait-store.js';
import { isCrisisContent } from './p003/memory-safety-filter.js';
import { conversationStore, type ConversationItem } from './p003/conversation-store.js';

export type ParsedReplyFeedback = {
  deliveryApproval?: 'story' | 'style';
  deliveryDisapproval?: boolean;
  contentStance?: 'agree' | 'disagree';
};

const compact = (text: string) => text.normalize('NFKC').replace(/[\s，、。,.！!~～]/gu, '');
const reference = '(?:(?:我)?(?:(?:你)?(?:刚刚|刚才)(?:你)?(?:讲|说)(?:的|得)?|(?:你)?(?:刚刚|刚才)(?:的)?|(?:你)?(?:刚)?(?:讲|说)的))?';
const target = '(?:这个|那个|刚才的|刚刚的|这段|那段|这种)?(?:小?故事|回答|回复|讲法|说法|表达方式|讲故事的方式|讲述方式|说话方式|讲解方式|解释方式)';
const positive = '(?:我(?:很|非常|特别|挺|真|好)?喜欢|我觉得(?:很|非常|特别|挺|真)?好听|(?:很|非常|特别|挺|真|太)?好听|讲得(?:真|很|特别|挺|非常)?好|(?:很|挺|蛮)?不错)';
const post = new RegExp('^' + reference + target + positive + '(?:了|啊|呀|呢)?$', 'u');
const pre = new RegExp('^我(?:很|特别|非常|挺|真|好)?喜欢' + reference + target + '(?:啊|呀)?$', 'u');

const contentTarget = '(?:刚才的?|刚刚的?|这个|那个|这段|那段|里面的?)?(?:内容(?:本身)?|观点|结论|说法|道理|看法)';
const contentDisagreePost = new RegExp('^(?:但是?|不过|可是|只是)?' + contentTarget + '我(?:并)?不(?:太|怎么)?(?:同意|认同|认可|赞同|赞成)(?:啊|呀|呢)?$', 'u');
const contentDisagreePre = new RegExp('^(?:但是?|不过|可是|只是)?我(?:并)?不(?:太|怎么)?(?:同意|认同|认可|赞同|赞成)' + contentTarget + '(?:啊|呀|呢)?$', 'u');
const contentDisagreeBare = new RegExp('^(?:但是?|不过|可是|只是)?不同意' + contentTarget + '(?:啊|呀|呢)?$', 'u');

function singleDeliveryApproval(clause: string): 'story' | 'style' | undefined {
  const q = compact(clause).replace(/^(?:但是?|不过|可是|只是|虽然)/u, '');
  if (!post.test(q) && !pre.test(q)) return;
  // A bare preference ("我喜欢故事") is about a category, not a particular answer.
  if (!/(?:刚才|刚刚|这|那|你(?:刚)?(?:讲|说)的)/u.test(q)) return;
  return /故事/u.test(q) && !/方式|讲法|说法|表达/u.test(q) ? 'story' : 'style';
}

function isContentDisagreementClause(clause: string): boolean {
  const q = compact(clause);
  if (/[?？]|[吗么]$/u.test(q)) return false;
  return contentDisagreePost.test(q) || contentDisagreePre.test(q) || contentDisagreeBare.test(q);
}

/** Parse explicit single- or multi-dimension feedback on the immediately preceding reply. */
export function parseReplyFeedback(text: string): ParsedReplyFeedback | undefined {
  const raw = text.normalize('NFKC').trim();
  if (!raw || /[?？]|[吗么][。！!\s]*$/u.test(raw)) return;
  if (/^(?:我(?:的)?(?:朋友|同事|同学|家人)|他|她)/u.test(raw)) return;

  const direct = singleDeliveryApproval(raw);
  if (direct) return { deliveryApproval: direct };
  if (isContentDisagreementClause(raw)) return { contentStance: 'disagree' };

  const parts = raw.split(/[，,。；;！!]+|(?=(?:但是|但|不过|可是|只是))/u).map(s => s.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4) return;
  let deliveryApproval: 'story' | 'style' | undefined;
  let contentStance: 'agree' | 'disagree' | undefined;
  for (const part of parts) {
    const cleaned = part.replace(/^(?:但是|但|不过|可是|只是)/u, '').trim();
    const app = singleDeliveryApproval(cleaned);
    if (app) { deliveryApproval = app; continue; }
    if (isContentDisagreementClause(part)) { contentStance = 'disagree'; continue; }
    // Any unrecognized clause (e.g. an unrelated statement or question) disqualifies automatic feedback.
    return;
  }
  if (!deliveryApproval && !contentStance) return;
  return { deliveryApproval, contentStance };
}

export function explicitReplyApproval(text: string): 'story' | 'style' | undefined {
  return parseReplyFeedback(text)?.deliveryApproval;
}

export function replyFeedbackAcknowledgement(text: string): string | undefined {
  const parsed = parseReplyFeedback(text);
  if (!parsed) return;
  if (parsed.deliveryApproval && parsed.contentStance === 'disagree') {
    return '明白了，我记下你喜欢这种讲法，但不同意刚才的内容。';
  }
  if (parsed.contentStance === 'disagree') {
    return '明白了，我记下你不同意刚才的内容，不会把它当成你的认同。';
  }
  if (parsed.deliveryApproval) {
    return '谢谢，我很高兴你喜欢。';
  }
}

// A statement or question about this reply belongs to conversation feedback. It
// supplies no evidence for a general owner preference, regardless of polarity.
export function isReplyFeedback(text: string): boolean {
  if (parseReplyFeedback(text)) return true;
  const normalized = compact(text).replace(/[?？]+$/u, '').replace(/(?:吗|么)$/u, '')
    .replace(/不(?:太|怎么)?喜欢/u, '喜欢').replace(/不好听/u, '好听');
  return !!singleDeliveryApproval(normalized);
}

function isStoryTurn(question: string, answer: string): boolean {
  if (/^(?:(?:好的|当然可以|没问题|可以|嗯)[，。！\s]*)*(?:$|抱歉|暂时不能|我(?:目前|暂时)?(?:不能|没法|无法)|你想听什么)/u.test(answer.trim())) return false;
  // A named storytelling request plus the user's own assessment works for short
  // stories, including ones with no conventional opening. Never infer genre from length.
  const q = compact(question);
  const requested = /(?:讲|说|编|写|听|来|读|念)[\p{Script=Han}]{0,25}(?:故事|童话|寓言)/u.test(q)
    && !/(?:不要|不想|别|不喜欢|为什么|有什么好处|分析|点评|评价|提纲|大纲|定义|是什么意思|如何|怎么讲|讲故事的)/u.test(q);
  return requested || /^(?:从前|很久很久以前|在很久很久以前|有一天[，,]|传说[，,])/u.test(answer.trim());
}

export class PersonalStoryFeedback {
  private readonly db: DatabaseSync;
  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir,'profile.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    try {
      const cols = this.db.prepare('PRAGMA table_info(growth_event)').all();
      for (const col of ['reply_msg_id','feedback_msg_id']) {
        if (!cols.some(c => c.name === col)) this.db.exec('ALTER TABLE growth_event ADD COLUMN ' + col + ' TEXT');
      }
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS personal_growth_reply ON growth_event(account_id,reply_msg_id,rule) WHERE reply_msg_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS personal_growth_feedback ON growth_event(account_id,feedback_msg_id,rule) WHERE feedback_msg_id IS NOT NULL; COMMIT`);
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  record(owner: string, question: ConversationItem, reply: ConversationItem, feedback: ConversationItem): void {
    const parsed = parseReplyFeedback(feedback.text);
    if (!parsed || isReplyFeedback(question.text) || !conversationStore.canRateReply(reply.id)
      || [question,reply,feedback].some(x => x.account_id !== owner || x.session_id !== feedback.session_id || isCrisisContent(x.text))
      || question.role !== 'user' || reply.role !== 'assistant' || feedback.role !== 'user'
      || feedback.ts < reply.ts) return;
    const approval = parsed.deliveryApproval;
    const story = isStoryTurn(question.text,reply.text);
    if (approval === 'story' && !story) return;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const recorded = this.db.prepare('SELECT 1 FROM growth_event WHERE account_id=? AND (reply_msg_id=? OR feedback_msg_id=?) LIMIT 1')
        .get(owner,reply.id,feedback.id);
      if (!recorded) {
        const event = this.db.prepare(`INSERT INTO growth_event(id,account_id,ts,module,dimension,from_val,to_val,trigger_quote,rule,theory,note,reply_msg_id,feedback_msg_id)
          VALUES(?,?,?,?,?,?,?,?,?,'reinforcement',?,?,?)`);
        if (approval) {
          const exampleId = 'personal-fb-' + randomUUID();
          event.run(exampleId,owner,now,'style','讲法','','明确喜欢',feedback.text.slice(0,50),'explicit_style_feedback',
            parsed.contentStance === 'disagree'
              ? '主人明确肯定同一通话内上一条回答的讲法（仅讲法维度，不含内容认同）'
              : '主人明确肯定同一通话内的上一条回答',
            reply.id,feedback.id);
          // The old latent vector dimensions had model-inferred valence and engagement.
          // This entry is explicitly chosen by the owner. Do not assign a guessed score.
          this.db.prepare(`INSERT INTO style_pool(id,account_id,vector,child_said,xiaoke_did,mass,created_at,last_used_at)
            VALUES(?,?,'[0,0,0,0]',?,?,2,?,?)`).run(exampleId,owner,question.text.slice(0,60),reply.text.slice(0,60),now,now);
          // Keep at most 30 new explicit examples. Pre-existing unverified examples are untouched.
          this.db.prepare(`DELETE FROM style_pool WHERE account_id=? AND id IN
            (SELECT id FROM style_pool WHERE account_id=? AND id LIKE 'personal-fb-%' ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 30)`).run(owner,owner);
          // Only reinforce storytelling trait when the owner did not disagree with the content.
          if (story && parsed.contentStance !== 'disagree') {
            const from = traitStore.get(owner).storytelling;
            const to = clampTrait('storytelling',from + 0.02,traitStore.baselineFor(owner).storytelling);
            if (to > from + 1e-9 && traitStore.organicMovedToday(owner,'storytelling') + (to-from) <= DAILY_ORGANIC_CAP + 1e-9) {
              this.db.prepare(`INSERT INTO trait_state(account_id,storytelling,updated_at) VALUES(?,?,?)
                ON CONFLICT(account_id) DO UPDATE SET storytelling=excluded.storytelling,updated_at=excluded.updated_at`).run(owner,to,now);
              event.run(randomUUID(),owner,now,'trait',TRAIT_LABELS.storytelling,String(from),String(to),feedback.text.slice(0,50),'explicit_story_feedback',
                '主人明确肯定同一通话内的上一段故事',reply.id,feedback.id);
            }
          }
        }
        if (parsed.contentStance === 'disagree') {
          event.run(randomUUID(),owner,now,'content','内容观点','','不同意内容',feedback.text.slice(0,50),'explicit_content_disagreement',
            '主人明确不同意同一通话内上一条回答的内容（不记为认同）',reply.id,feedback.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
