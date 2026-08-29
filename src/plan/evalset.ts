/**
 * The fixed eval set — implementation plan §13 and the Phase 4 exit criterion:
 * "ten of ten eval prompts produce schema-valid drafts on first or second
 * attempt, and pass the pre-generation linter."
 *
 * Ten prompts, fixed. They are not ten variations on a trailer: the set spans
 * all four style profiles, 20s to 60s, and beds versus silence, because the
 * failures worth catching are the ones that only appear at the edges of the
 * parameter space. A 20s brief and a 60s brief go down different branches of
 * every scene-count and word-budget calculation in the planner.
 *
 * Kept here rather than in the script so Phase 6 can render the same ten and
 * diff golden frames against them (§13). Changing a prompt invalidates the
 * goldens, so treat the list as append-mostly.
 *
 * ## English only, since 6 August
 *
 * The set used to be seven Romanian briefs and three English ones, which is what
 * a Romanian-market tool would naturally test against. It is now all English, on
 * instruction, and the measurement behind that decision is worth keeping next to
 * the list:
 *
 * `FootageRequest.prompt` is an instruction to a generative model, and those
 * models are English-first. Measured on LTX-Video 2B with everything else held
 * constant — same model, same 40 steps, same seed derivation — a Romanian prompt
 * produced an illegible pseudo-text rectangle filling the frame, and an English
 * one produced usable footage. See `HANDOFF.md` §8.
 *
 * **Note what this does and does not settle.** Romanian *speech* was never the
 * problem: Piper's `ro_RO-mihai` handled every diacritic correctly across 12
 * clips. So the `ro` branches in `src/plan/copy.ts` and the `Language` enum are
 * deliberately left in place and merely unused — the constraint is about which
 * language a *model* is prompted in, not about which language the tool can
 * speak. Removing that plumbing would be a schema change, and it would have to
 * be undone the day a Romanian voice-over is wanted again.
 */
import type { PlanRequest } from './types.js';

export interface EvalCase {
  id: string;
  request: PlanRequest;
}

export const EVAL_PROMPTS: EvalCase[] = [
  {
    id: 'platform-launch',
    request: {
      prompt:
        'Launch trailer for the Humans.ai platform: verifiable digital identity, ' +
        'one licensed avatar across several campaigns, rights stay with the real person.',
      targetDurationSec: 30,
      styleProfile: 'rapid-trailer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-hype-01',
    },
  },
  {
    id: 'creator-beta',
    request: {
      prompt:
        'Teaser for the creator beta opening: anyone can build a digital avatar in ' +
        'minutes and keeps the rights to everything they generate.',
      targetDurationSec: 30,
      styleProfile: 'hype-trailer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-hype-01',
    },
  },
  {
    id: 'licensing-explainer',
    request: {
      prompt:
        'Explain step by step how an avatar is licensed and how the right to use it ' +
        'is revoked. The audience is business customers assessing legal risk.',
      targetDurationSec: 40,
      styleProfile: 'product-explainer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-calm-01',
    },
  },
  {
    id: 'investor-deck',
    request: {
      prompt:
        'Investor presentation for Humans.ai. We build the identity infrastructure that ' +
        'ties a digital likeness to a verified person. Licensing that likeness is the ' +
        'revenue model, and every use settles on the ledger automatically.',
      targetDurationSec: 45,
      styleProfile: 'corporate-clean',
      language: 'en',
      aspect: '16:9',
      musicBedId: null,
    },
  },
  {
    id: 'ledger-explainer',
    request: {
      prompt:
        'Explain how the licensing ledger records every playback of an avatar, who can ' +
        'audit it, and how consent is revoked. Audience is technical partners.',
      targetDurationSec: 35,
      styleProfile: 'product-explainer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-calm-01',
    },
  },
  {
    id: 'open-beta',
    request: {
      prompt:
        'Short launch teaser for the open beta: build a digital avatar in minutes and ' +
        'keep the rights to everything you generate.',
      targetDurationSec: 60,
      styleProfile: 'hype-trailer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-hype-01',
    },
  },
  {
    id: 'event-recap',
    request: {
      prompt:
        'Recap of the developer conference. Live demos put the verification flow on stage ' +
        'for the first time. Three partners shipped integrations during the week. The ' +
        'creator programme opened to applications on the closing day.',
      targetDurationSec: 75,
      styleProfile: 'rapid-trailer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-hype-01',
    },
  },
  {
    id: 'annual-report',
    request: {
      prompt:
        'Year in review for the community. Licensed avatars grew fourfold across the ' +
        'platform. An independent audit of the ledger published its findings in full. ' +
        'We opened in four new markets, and next year the programme goes self-serve.',
      targetDurationSec: 90,
      styleProfile: 'corporate-clean',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-calm-01',
    },
  },
  {
    id: 'recruiting',
    request: {
      prompt:
        'Recruiting film for the engineering team. We build identity infrastructure that ' +
        'a person actually owns. Verification runs on-device and never ships a biometric ' +
        'anywhere. The ledger settles every licence without a middleman. Engineers here ' +
        'own a system, not a ticket queue.',
      targetDurationSec: 105,
      styleProfile: 'corporate-clean',
      language: 'en',
      aspect: '16:9',
      musicBedId: null,
    },
  },
  {
    id: 'partnership-announcement',
    request: {
      prompt:
        'Partnership announcement with a global advertising agency. One licensed avatar ' +
        'now carries a campaign across eleven languages. Production that took six weeks ' +
        'lands in five days. The talent is paid per use, automatically. Every placement ' +
        'stays auditable from the first frame to the invoice.',
      targetDurationSec: 120,
      styleProfile: 'hype-trailer',
      language: 'en',
      aspect: '16:9',
      musicBedId: 'bed-hype-01',
    },
  },
];
