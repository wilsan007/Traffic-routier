import { UnauthorizedException } from '@nestjs/common';

/**
 * Refuse un jeton de rafraîchissement présenté comme jeton d'accès. La
 * signature seule ne les distingue pas lorsque JWT_REFRESH_SECRET est absent
 * (ou identique à JWT_SECRET) : il faut contrôler le type du jeton.
 */
export function assertAccessToken(payload: { type?: unknown }): void {
  if (payload.type === 'refresh') {
    throw new UnauthorizedException('Token invalide');
  }
}
