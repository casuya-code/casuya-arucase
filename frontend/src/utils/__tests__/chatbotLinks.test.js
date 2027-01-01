import { describe, it, expect } from 'vitest';
import { tokenizeChatLinks } from '../chatbotLinks';

describe('tokenizeChatLinks', () => {
  it('turns URLs into https links and strips trailing punctuation', () => {
    const tokens = tokenizeChatLinks('See https://arucase.ac.tz/admissions, or www.arucase.ac.tz/fees.');
    const links = tokens.filter((t) => t.type === 'link');
    expect(links).toEqual([
      expect.objectContaining({
        value: 'https://arucase.ac.tz/admissions',
        href: 'https://arucase.ac.tz/admissions',
      }),
      expect.objectContaining({
        value: 'www.arucase.ac.tz/fees',
        href: 'https://www.arucase.ac.tz/fees',
      }),
    ]);
    expect(tokens.map((t) => t.value).join('')).toBe('See https://arucase.ac.tz/admissions, or www.arucase.ac.tz/fees.');
  });

  it('turns email addresses into mailto links', () => {
    const tokens = tokenizeChatLinks('Email arucase@gmail.com for help.');
    const link = tokens.find((t) => t.type === 'link');
    expect(link).toEqual(
      expect.objectContaining({
        value: 'arucase@gmail.com',
        href: 'mailto:arucase@gmail.com',
        isEmail: true,
      })
    );
  });

  it('leaves plain text untouched', () => {
    expect(tokenizeChatLinks('Ada ni Tsh 350,000.')).toEqual([
      { type: 'text', value: 'Ada ni Tsh 350,000.' },
    ]);
  });
});
