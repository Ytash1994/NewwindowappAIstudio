import { resolvedFirebaseEnv } from "./config/firebaseConfig.prod";
import type {
  EmulatorRuntimeConfig,
  FirebaseRuntimeConfig,
  ResolvedFirebaseEnvironment,
  ShubbakiAppEnv,
} from "./config/firebaseEnv";

export const firebaseEnvironment: ResolvedFirebaseEnvironment = resolvedFirebaseEnv;
export const firebaseConfig: Readonly<FirebaseRuntimeConfig> = resolvedFirebaseEnv.config;
export const appEnvironment: ShubbakiAppEnv = resolvedFirebaseEnv.env;
export const isStagingEnvironment: boolean = resolvedFirebaseEnv.env === "staging";
export const emulatorConfig: Readonly<EmulatorRuntimeConfig> | null = resolvedFirebaseEnv.emulator;
export const isProdOverrideInDev: boolean = resolvedFirebaseEnv.isProdOverrideInDev;

export function getFirebaseAuthConsoleUrl(): string {
  return `https://console.firebase.google.com/project/${firebaseConfig.projectId}/authentication/users`;
}
