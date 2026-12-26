/**
 * Classifier vocabulary. nax-ai's own types; nothing here carries a pi-ai type.
 */

import type { ClientApp } from "../protocols/client-app.ts";
import type { GatewayOptions } from "../protocols/gateway.ts";
import type { Pricing } from "../providers/types.ts";
import type { CredentialStore, TokenUsage } from "../types.ts";

export type ClassifyQuestion =
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }
  | {
      readonly type: "bool";
      readonly instructions: string;
      readonly criteria: { readonly true: string; readonly false: string };
    };

export type ClassifyAnswer =
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence: number;
    }
  | { readonly type: "score"; readonly score: number; readonly confidence: number }
  | { readonly type: "bool"; readonly probability: number };

/** `data` is base64 without a data-URL prefix. */
export interface ClassifyImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface ClassifyRequest {
  readonly state: Readonly<Record<string, unknown>>;
  readonly images?: readonly ClassifyImage[];
  readonly questions: Readonly<Record<string, ClassifyQuestion>>;
  readonly signal?: AbortSignal;
}

export interface ClassifierModel {
  readonly id: string;
  readonly provider: string;
  /** pi-ai's classifier api id, e.g. "typesafe-system-one". */
  readonly protocol: string;
  readonly contextWindow: number;
  readonly input: readonly ("text" | "image")[];
  readonly pricing: Pricing;
}

export type ClassifyResult =
  | {
      readonly status: "answered";
      readonly answers: Readonly<Record<string, ClassifyAnswer>>;
      readonly usage?: TokenUsage;
    }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "aborted" };

export interface Classifier {
  model(provider: string, id: string): Promise<ClassifierModel>;
  listModels(provider?: string): Promise<readonly ClassifierModel[]>;
  /** Total: resolves for every provider, credential and transport failure. */
  classify(model: ClassifierModel, request: ClassifyRequest): Promise<ClassifyResult>;
}

export interface ClassifierOptions {
  readonly credentials?: CredentialStore;
  readonly clientApp?: ClientApp;
  readonly gateway?: GatewayOptions;
}
