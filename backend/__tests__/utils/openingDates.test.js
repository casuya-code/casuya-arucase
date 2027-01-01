const {
  extractDatesFromText,
  extractOpeningDatesFromText,
  compareIso,
  formatIsoLong,
} = require('../../utils/openingDates');

describe('openingDates helpers', () => {
  it('reads mixed Tanzanian date formats', () => {
    const found = extractDatesFromText(
      'Shule inafungua 08.01.2027. Pia 08/01/2027 na 8 Januari 2027.'
    ).map((hit) => hit.iso);
    expect(new Set(found)).toEqual(new Set(['2027-01-08']));
  });

  it('ignores dates on lines that are not about opening/reporting', () => {
    const text = [
      'Shule itafunguliwa tarehe 3 Julai 2026.',
      'Malipo yafanywe kabla ya 15.02.2027.',
      'Maelezo zaidi yanatolewa na ofisi ya shule wakati wowote.',
      'Ada hii inajumuisha michango yote ya kawaida ya muhula mzima wa masomo.',
      'Tafadhali wasiliana na ofisi kwa maelezo zaidi kuhusu malipo haya ya shule.',
      'Onyo hili linatumika kwa wanafunzi wote wa shule hii na wazazi wao kwa muhula wote wa masomo.',
      'Kumbuka kwamba risiti ya benki inapaswa kuwasilishwa kwa ofisi ya shule kabla ya tarehe iliyotajwa.',
      'Wanafunzi wanaripoti 10 Septemba 2026.',
    ].join('\n');
    const hits = extractOpeningDatesFromText(text).map((hit) => hit.iso);
    expect(hits).toEqual(['2026-07-03', '2026-09-10']);
  });

  it('prefers upcoming dates over past dates when sorting', () => {
    const sorted = ['2026-07-03', '2027-01-08', '2027-01-10'].sort((a, b) =>
      compareIso(a, b, '2027-01-01')
    );
    expect(sorted).toEqual(['2027-01-08', '2027-01-10', '2026-07-03']);
  });

  it('formats dates naturally in English and Kiswahili', () => {
    expect(formatIsoLong('2027-01-08', 'en')).toBe('Friday, 8 January 2027');
    expect(formatIsoLong('2027-01-08', 'sw')).toBe('Ijumaa, 8 Januari 2027');
  });
});
