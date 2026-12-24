import type { ModConfigFormat } from '@worldfoundry/backend/contract';

export type { ModConfigFormat };

export type FieldKind = 'boolean' | 'integer' | 'decimal' | 'text' | 'choice';

export interface ConfigField {
  // stable while values change
  id: string;
  // [] is the top level; "#2" is the second element of a list
  section: string[];
  key: string;
  // from the comments, without the lines that became the metadata below; '' without one
  description: string;
  kind: FieldKind;
  // decoded, without quotes; boolean as 'true' / 'false'
  value: string;
  default?: string;
  min?: number;
  max?: number;
  // for 'choice'
  options?: string[];
  // password, token, secret, api key, webhook ... in the key
  secret: boolean;
}

export interface ParsedConfig {
  fields: ConfigField[];
  // values that only the text view can change (lists, multi-line texts ...)
  textOnly: number;
  // the text is damaged there; fields is then empty
  problem: { line: number } | null;
}

export type ValueProblem = 'integer' | 'decimal' | 'range' | 'choice' | 'line';
