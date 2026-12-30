import { AccountService } from "./auth/accounts";
import { BookingService } from "./bookings";
import { getDb } from "./db";
import { Mailer } from "./email/mailer";
import { Notifier } from "./email/notifier";
import { getPortAdapter } from "./ports";
import { publicBaseUrl } from "./publicUrl";
import { RatesService } from "./ratesService";
import { ExceptionSettingsService } from "./exceptionSettingsService";
import { ApiTokenService } from "./auth/apiTokens";
import { EmptiesService } from "./emptiesService";
import { OAuthService } from "./auth/oauth";

let bookings: BookingService | null = null;
let accounts: AccountService | null = null;
let mailer: Mailer | null = null;
let notifier: Notifier | null = null;
let rates: RatesService | null = null;

export function ratesService(): RatesService {
  rates ??= new RatesService(getDb());
  return rates;
}

/** Public address for links in emails (no request to read it from in background jobs). */
let exceptionSettings: ExceptionSettingsService | null = null;
export function exceptionSettingsService(): ExceptionSettingsService {
  exceptionSettings ??= new ExceptionSettingsService(getDb());
  return exceptionSettings;
}

let empties: EmptiesService | null = null;
export function emptiesService(): EmptiesService {
  empties ??= new EmptiesService(getDb(), getPortAdapter());
  return empties;
}

let oauth: OAuthService | null = null;
export function oauthService(): OAuthService {
  oauth ??= new OAuthService(getDb());
  return oauth;
}

let apiTokens: ApiTokenService | null = null;
export function apiTokenService(): ApiTokenService {
  apiTokens ??= new ApiTokenService(getDb());
  return apiTokens;
}

export function linkBase(): string {
  return publicBaseUrl() ?? `http://localhost:${process.env.PORT ?? "3000"}`;
}

export function accountService(): AccountService {
  accounts ??= new AccountService(getDb());
  return accounts;
}

export function mailService(): Mailer {
  mailer ??= new Mailer(getDb());
  return mailer;
}

export function bookingService(): BookingService {
  if (!bookings) {
    bookings = new BookingService(getDb(), getPortAdapter());
    notifier = new Notifier(getDb(), accountService(), bookings, mailService(), linkBase);
    const n = notifier;
    bookings.onSnapshot = (id) => n.onSnapshot(id);
  }
  return bookings;
}

export function notificationService(): Notifier {
  bookingService();
  return notifier!;
}
