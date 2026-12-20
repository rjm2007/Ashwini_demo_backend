import { Injectable, UnauthorizedException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import * as bcrypt from "bcrypt";
import * as jwt from "jsonwebtoken";
import { UserEntity } from "../../database/entities/user.entity";
import { AuthPayload } from "./interfaces/auth-payload.interface";
import { requireJwtSecret } from "./jwt-secret";

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly usersRepository: Repository<UserEntity>
  ) {}

  async login(email: string, password: string): Promise<{ token: string; user: Partial<UserEntity> }> {
    // This function validates credentials and returns signed JWT token.
    const user = await this.usersRepository.findOne({ where: { email } });
    if (!user) {
      throw new UnauthorizedException("Invalid credentials");
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException("Invalid credentials");
    }

    const payload: AuthPayload = { userId: user.id, email: user.email, role: user.role };
    const expiresIn = (process.env.JWT_EXPIRY || "24h") as jwt.SignOptions["expiresIn"];
    const token = jwt.sign(payload, requireJwtSecret(), { expiresIn });

    return {
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role }
    };
  }
}
