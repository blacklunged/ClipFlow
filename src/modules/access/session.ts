import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

const MAX_AGE_SECONDS = 12 * 60 * 60;

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class OperatorSession {
  constructor(
    readonly actorId: string,
    private readonly token: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!actorId || !token)
      throw new Error('Operator session is not configured');
  }

  private sign(value: string): string {
    return createHmac('sha256', this.token).update(value).digest('hex');
  }

  login(
    token: string,
    response: ServerResponse,
  ): { actorId: string; csrfToken: string } {
    if (!equal(token, this.token)) throw new UnauthorizedException();
    const expiresAt = this.now() + MAX_AGE_SECONDS * 1000;
    const payload = `${Buffer.from(this.actorId).toString('base64url')}.${expiresAt}`;
    const cookie = `${payload}.${this.sign(payload)}`;
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    response.setHeader(
      'Set-Cookie',
      `clipflow_session=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_SECONDS}${secure}`,
    );
    return { actorId: this.actorId, csrfToken: this.sign(`csrf:${cookie}`) };
  }

  require(
    request: IncomingMessage,
    mutate = false,
  ): { actorId: string; csrfToken: string } {
    const raw = request.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('clipflow_session='))
      ?.slice('clipflow_session='.length);
    if (!raw) throw new UnauthorizedException();
    const parts = raw.split('.');
    if (parts.length !== 3) throw new UnauthorizedException();
    const payload = `${parts[0]}.${parts[1]}`;
    const expiresAt = Number(parts[1]);
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= this.now() ||
      !equal(parts[2], this.sign(payload)) ||
      Buffer.from(parts[0], 'base64url').toString() !== this.actorId
    )
      throw new UnauthorizedException();
    const csrfToken = this.sign(`csrf:${raw}`);
    if (
      mutate &&
      !equal(String(request.headers['x-csrf-token'] ?? ''), csrfToken)
    )
      throw new ForbiddenException('CSRF token required');
    return { actorId: this.actorId, csrfToken };
  }
}
