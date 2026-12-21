import { Controller, Get, Post, Body, Req, UnauthorizedException } from "@nestjs/common";
import { Request } from "express";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";
import { Public } from "../../common/decorators/public.decorator";

@Controller("auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // Necessarily anonymous — this is where callers obtain a token.
  @Public()
  @Post("login")
  async login(@Body() dto: LoginDto, @Req() req: Request) {
    // Rate-limited per client address + email (see LoginRateLimiter).
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    return this.authService.login(dto.email, dto.password, ip);
  }

  @Get("me")
  getMe(@Req() req: Request & { user?: Record<string, unknown> }) {
    // This function returns user data that middleware put on request.
    if (!req.user) {
      throw new UnauthorizedException("Not authenticated");
    }
    return req.user;
  }
}
