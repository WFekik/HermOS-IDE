/**
 * Conversation todos with DB persistence (a hidden __todos__: plugin row)
 * for recovery across restarts, plus live pub/sub updates.
 */
import { db } from "@/lib/db";
import { publishTodos } from "@/lib/todo-pubsub";
import type { AgentTodo } from "./schemas";

// In-memory conversation todos with DB persistence for recovery across restarts.

export const TODOS_NAME_PREFIX = "__todos__:";
export const todosStore = new Map<string, AgentTodo[]>();

export function todosPluginName(conversationId: string): string {
  return `${TODOS_NAME_PREFIX}${conversationId}`;
}

/** Load agent todos from the DB Plugin table. */
export async function loadTodosFromDb(userId: string, conversationId: string): Promise<AgentTodo[]> {
  try {
    const row = await db.plugin.findFirst({
      where: { userId, name: todosPluginName(conversationId) },
    });
    if (!row || !row.config) return [];
    const parsed = JSON.parse(row.config);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t: unknown): t is Record<string, unknown> => typeof t === "object" && t !== null)
      .map((t: Record<string, unknown>) => ({
        id: typeof t.id === "string" ? t.id : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        content: typeof t.text === "string" ? t.text : typeof t.content === "string" ? t.content : "",
        status: (t.completed === true || t.completed === "true") ? ("completed" as const) : (typeof t.status === "string" && ["pending", "in_progress", "completed"].includes(t.status) ? t.status as "pending" | "in_progress" | "completed" : "pending" as const),
        priority: (t.priority === "high" || t.priority === "medium" || t.priority === "low") ? (t.priority as "high" | "medium" | "low") : undefined,
      }))
      .filter((t: AgentTodo) => t.content.length > 0);
  } catch {
    return [];
  }
}

/** Persist agent todos to the DB Plugin table. */
export async function saveTodosToDb(userId: string, conversationId: string, todos: AgentTodo[]): Promise<void> {
  try {
    const json = JSON.stringify(todos.map((t) => ({
      id: t.id,
      text: t.content,
      status: t.status,
      completed: t.status === "completed",
      priority: t.priority,
      createdAt: new Date().toISOString(),
    })));
    const name = todosPluginName(conversationId);
    await db.plugin.upsert({
      where: { userId_name: { userId, name } },
      update: { config: json },
      create: {
        userId,
        name,
        description: "Todo list (auto-managed)",
        type: "plugin",
        source: "system",
        enabled: true,
        config: json,
      },
    });
  } catch {
    // Non-critical — todos still work in-memory
  }
}

/** Read current todos for conversation from memory cache or DB fallback. */
export async function getTodos(userId: string, conversationId: string): Promise<AgentTodo[]> {
  if (!conversationId) return [];
  const mem = todosStore.get(conversationId);
  if (mem) return mem.map((t) => ({ ...t }));
  const dbTodos = await loadTodosFromDb(userId, conversationId);
  if (dbTodos.length > 0) {
    todosStore.set(conversationId, dbTodos);
  }
  return dbTodos.map((t) => ({ ...t }));
}

/** Replace todo list for a conversation across in-memory cache and DB. */
export async function setTodos(userId: string, conversationId: string, todos: AgentTodo[]): Promise<AgentTodo[]> {
  if (!conversationId) return [];
  const stored = todos.map((t) => ({ ...t }));
  todosStore.set(conversationId, stored);
  await saveTodosToDb(userId, conversationId, stored);
  // Broadcast update via SSE stream to active UI subscribers.
  try {
    publishTodos(
      userId,
      conversationId,
      stored.map((t) => ({
        id: t.id,
        content: t.content,
        status: t.status,
        priority: t.priority ?? "medium",
      })),
    );
  } catch {
    // never let pubsub failures break the tool
  }
  return stored.map((t) => ({ ...t }));
}

/** Delete agent todos from the DB Plugin table. */
export async function deleteTodosFromDb(userId: string, conversationId: string): Promise<void> {
  try {
    const name = todosPluginName(conversationId);
    await db.plugin.deleteMany({ where: { userId, name } });
  } catch {
    // Non-critical
  }
}

/** Drop the todo list for a conversation in memory and DB, broadcasting an empty update. */
export async function clearTodos(userId: string, conversationId: string): Promise<void> {
  if (!conversationId) return;
  todosStore.delete(conversationId);
  await deleteTodosFromDb(userId, conversationId);
  try {
    publishTodos(userId, conversationId, []);
  } catch {
    // never let pubsub failures break cleanup
  }
}
