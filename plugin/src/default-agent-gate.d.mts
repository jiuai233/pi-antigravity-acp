export interface NativeReadScope {
  archiveDirectory: string;
  brainDirectory: string;
}

export function isNativeConversationId(id: string): boolean;
export function allowsNativeRead(name: unknown, args: unknown, sessionId: string, scope: NativeReadScope): boolean;
