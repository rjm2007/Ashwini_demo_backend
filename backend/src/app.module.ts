import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { ConfigModule } from "@nestjs/config";
import { DatabaseModule } from "./database/database.module";
import { AuthMiddleware } from "./common/middleware/auth.middleware";
import { RolesGuard } from "./common/guards/roles.guard";
import { StripCostInterceptor } from "./common/interceptors/strip-cost.interceptor";
import { AuthModule } from "./modules/auth/auth.module";
import { DocumentsModule } from "./modules/documents/documents.module";
import { ReviewModule } from "./modules/review/review.module";
import { QueryModule } from "./modules/query/query.module";
import { DashboardModule } from "./modules/dashboard/dashboard.module";
import { SupportModule } from "./modules/support/support.module";
import { CostModule } from "./modules/cost/cost.module";
import { DefectsModule } from "./modules/defects/defects.module";
import { AppSettingsModule } from "./modules/app-settings/app-settings.module";
import { AnalyticsModule } from "./modules/analytics/analytics.module";
import { VehiclesModule } from "./modules/vehicles/vehicles.module";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    AuthModule,
    DocumentsModule,
    ReviewModule,
    QueryModule,
    DashboardModule,
    SupportModule,
    CostModule,
    DefectsModule,
    AppSettingsModule,
    AnalyticsModule,
    VehiclesModule
  ],
  providers: [
    // Applied to EVERY route. Routes are authenticated by default and must
    // opt out explicitly with @Public(); previously any controller method
    // without @Roles() was reachable with no token at all.
    { provide: APP_GUARD, useClass: RolesGuard },
    // Cost figures are admin-only: stripped from every response to anyone else.
    { provide: APP_INTERCEPTOR, useClass: StripCostInterceptor }
  ]
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Auth middleware on every endpoint except login.
    consumer.apply(AuthMiddleware).exclude("auth/login").forRoutes("*");
  }
}
