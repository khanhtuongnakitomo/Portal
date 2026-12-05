export interface JwtPayload {
  sub: string;
  email: string;
  type: 'access';
}

/** Refresh token claims; the token id is the standard `jti` claim. */
export interface RefreshJwtPayload {
  sub: string;
  /** Token family: every rotation of one login shares it. */
  fam: string;
  type: 'refresh';
}
