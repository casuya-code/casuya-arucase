const { buildChatFallbackReply } = require('../../utils/chatFallback');
const { isPreFormOneFeeQuestion } = require('../../utils/preFormOnePolicy');

const OPENING = '2027-01-08';

const knowledgeBase = `
=== CURRENT OPENING / REPORTING DATE (latest official Fees announcements) ===
Status: upcoming
Opening date (ISO): ${OPENING}
Opening date (English): Friday, 8 January 2027
Opening date (Kiswahili): Ijumaa, 8 Januari 2027
Most recently updated notice: FORM VI / Stream HGL / 2026 / First Term (updated 2026-11-22)
Upcoming dates published in the latest notices:
- ${OPENING} (8 January 2027): FORM I A, PRE-FORM ONE NA
Use this date for "shule inafungua lini". For a Kiswahili reply use only the Kiswahili line.

=== SCHOOL FEES — use this first for ada, malipo, TZS, Form I–VI, Pre-Form One ===
The LATEST OFFICIAL FEES ANNOUNCEMENTS are authoritative.

=== LATEST OFFICIAL FEES ANNOUNCEMENTS (Admin → Fees; newest notice for each class/stream) ===
--- PRE-FORM ONE / Stream NA / 2027 / Second Term / updated 2026-12-20 ---
1. Ada ya Mwaka ni Tsh 1,800,000/= kwa mwaka (au nusu Tsh 900,000/=).
2. Fedha za Ujenzi ni Tsh 100,000/= kwa kila mwanafunzi kwa mwaka.
3. Kitambulisho Tsh 20,000/=.
4. Lipa ada kwenye NBC Arusha Branch namba 014103009113.
5. Mchango wa ujenzi lipa CRDB namba 0150403091800.
6. Shule haipokei fedha taslimu.
7. Shule itafunguliwa tarehe ${OPENING}.

--- FORM I / Stream A / 2026 / First Term / updated 2026-11-22 ---
1. Ada ni Tshs 1,800,000/= kwa mwaka (au nusu Tshs 900,000/=).
2. Fedha za Ujenzi Tsh 100,000/= kwa kila mwanafunzi kwa mwaka.
3. Lipa ada NBC namba 014103009113.
4. Ujenzi CRDB namba 0150403091800.
5. Wanafunzi wanaripoti tarehe ${OPENING}.

=== SCHOOL FEES (older public page) ===
Pre-Form One TZS 250,000. Form One TZS 1,500,000.
`;

describe('chatFallback latest opening and fees', () => {
  it('answers opening date from the structured latest section, not the old July date', () => {
    const sw = buildChatFallbackReply('Shule inafungua lini?', knowledgeBase);
    expect(sw).toContain('8 Januari 2027');
    expect(sw).not.toContain('3 Julai');

    const en = buildChatFallbackReply('When does school open?', knowledgeBase);
    expect(en).toContain('8 January 2027');
    expect(en).not.toContain('3 July');
  });

  it('quotes the official 350,000 Pre-Form One fee and joining-form guidance', () => {
    const sw = buildChatFallbackReply('Ada ya Pre-Form One ni ngapi?', knowledgeBase);
    expect(sw).toContain('350,000');
    expect(sw).not.toContain('1,800,000');
    expect(sw).not.toContain('250,000');
    expect(sw).toContain('fomu ya kujiunga');
    expect(sw).toContain('/admissions');

    const en = buildChatFallbackReply('How much is Pre-Form One?', knowledgeBase);
    expect(en).toContain('350,000');
    expect(en).not.toContain('1,800,000');
    expect(en).not.toContain('250,000');
    expect(en).toContain('joining form');
  });

  it('detects Pre-Form One fee questions for the exact-fee guard', () => {
    expect(isPreFormOneFeeQuestion('Ada ya Pre-Form One ni ngapi?')).toBe(true);
    expect(isPreFormOneFeeQuestion('How much is Pre-Form One?')).toBe(true);
    expect(isPreFormOneFeeQuestion('When does Pre-Form One open?')).toBe(false);
    expect(isPreFormOneFeeQuestion('How much is Form One?')).toBe(false);
  });

  it('answers Form One from the latest notice', () => {
    const reply = buildChatFallbackReply('How much is Form One fees?', knowledgeBase);
    expect(reply).toContain('1,800,000');
    expect(reply).not.toContain('1,500,000');
  });

  it('answers cash-policy questions directly', () => {
    const reply = buildChatFallbackReply('Je, mnapokea malipo kwa mkono?', knowledgeBase);
    expect(reply).toContain('haipokei fedha taslimu');
    expect(reply).toContain('014103009113');
  });
});
