import type { Request } from 'express';
import { readCookie } from './refresh-cookie.js';

const withCookie = (cookie?: string) => ({ headers: { cookie } }) as unknown as Request;

describe('readCookie', () => {
  it('finds the named cookie among others', () => {
    expect(readCookie(withCookie('a=1; tne_refresh=abc.def; b=2'), 'tne_refresh')).toBe('abc.def');
  });

  it('returns undefined when the cookie is missing, empty or malformed', () => {
    expect(readCookie(withCookie(), 'tne_refresh')).toBeUndefined();
    expect(readCookie(withCookie('other=1'), 'tne_refresh')).toBeUndefined();
    expect(readCookie(withCookie('tne_refresh='), 'tne_refresh')).toBeUndefined();
    expect(readCookie(withCookie('tne_refresh=%E0%A4%A'), 'tne_refresh')).toBeUndefined();
  });

  it('does not match cookies whose name only ends with the wanted name', () => {
    expect(readCookie(withCookie('xtne_refresh=nope'), 'tne_refresh')).toBeUndefined();
  });
});
