import { Injectable, UnauthorizedException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import * as bcrypt from "bcrypt";
import * as jwt from "jsonwebtoken";
import { UserEntity } from "../../database/entities/user.entity";
import { AuthPayload } from "./interfaces/auth-payload.interface";
import { requireJwtSecret } from "./jwt-secret";
import { LoginRateLimiter } from "./login-rate-limiter";

/**
 * Compared against when the email is unknown, so an unknown email takes as long
 * as a wrong password (no account enumeration by timing). Same cost (12) as the
 * stored hashes (set-password uses 12).
 */
const DUMMY_HASH = bcrypt.hashSync("fixyee-dummy-password-never-valid", 12);

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly usersRepository: Repository<UserEntity>,
    private readonly limiter: LoginRateLimiter
  ) {}

  async login(email: string, password: string, ip = "unknown"): Promise<{ token: string; user: Partial<UserEntity> }> {
    // This function validates credentials and returns signed JWT token.
    this.limiter.check(ip, email);
    const user = await this.usersRepository.findOne({ where: { email } });
    const isValid = await bcrypt.compare(password, user?.passwordHash || DUMMY_HASH);
    if (!user || !isValid) {
      this.limiter.failed(ip, email);
      throw new UnauthorizedException("Invalid credentials");
    }
    this.limiter.succeeded(ip, email);

    const payload: AuthPayload = { userId: user.id, email: user.email, role: user.role };
    const expiresIn = (process.env.JWT_EXPIRY || "24h") as jwt.SignOptions["expiresIn"];
    const token = jwt.sign(payload, requireJwtSecret(), { expiresIn });

    return {
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role }
    };
  }
}
