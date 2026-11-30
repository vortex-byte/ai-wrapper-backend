export interface TitleGenerationInput {
  readonly modelId: string;
  readonly prompt: string;
  readonly requestId: string;
  readonly deadline?: number | undefined;
}

export interface TitleGenerator {
  generate(input: TitleGenerationInput): Promise<string | null>;
}
