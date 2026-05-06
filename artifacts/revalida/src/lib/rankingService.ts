import { supabase } from "@/lib/supabase";

export type GlobalRankRow = {
  id: string;
  name: string;
  xp_total: number;
  nivel: number;
  total_estacoes: number;
};

export type AreaRankRow = {
  id: string;
  name: string;
  nivel: number;
  area: string;
  total_estacoes: number;
  media_nota: number;
};

export type StreakRankRow = {
  id: string;
  name: string;
  nivel: number;
  streak_atual: number;
};

export type WeeklyRankRow = {
  id: string;
  name: string;
  nivel: number;
  estacoes_semana: number;
};

export async function fetchGlobalRanking(): Promise<GlobalRankRow[]> {
  const { data, error } = await supabase
    .from("ranking_global")
    .select("id, name, xp_total, nivel, total_estacoes")
    .limit(50);

  if (error) throw new Error(error.message);
  return (data ?? []) as GlobalRankRow[];
}

export async function fetchAreaRanking(area: string): Promise<AreaRankRow[]> {
  // Query direta na tabela sessions (ignora VIEW para compatibilidade máxima)
  const { data: sessions, error: sessErr } = await supabase
    .from("sessions")
    .select("user_id, nota")
    .eq("papel", "medico")
    .eq("area", area);

  if (sessErr) throw new Error(sessErr.message);
  if (!sessions || sessions.length === 0) return [];

  // Agregação client-side por usuário
  const byUser: Record<string, number[]> = {};
  for (const s of sessions as { user_id: string; nota: number }[]) {
    if (!byUser[s.user_id]) byUser[s.user_id] = [];
    byUser[s.user_id].push(s.nota);
  }

  const userIds = Object.keys(byUser);

  // Buscar perfis para montar o ranking
  const { data: profiles, error: profErr } = await supabase
    .from("profiles")
    .select("id, name, nivel")
    .in("id", userIds);

  if (profErr) throw new Error(profErr.message);

  const profileMap = new Map(
    (profiles ?? []).map((p: { id: string; name: string; nivel: number }) => [p.id, p]),
  );

  return userIds
    .map((uid) => {
      const notas = byUser[uid];
      const media = notas.reduce((a, b) => a + b, 0) / notas.length;
      const p = profileMap.get(uid);
      return {
        id: uid,
        name: p?.name ?? "Usuário",
        nivel: p?.nivel ?? 1,
        area,
        total_estacoes: notas.length,
        media_nota: Math.round(media * 100) / 100,
      };
    })
    .sort((a, b) => b.media_nota - a.media_nota)
    .slice(0, 50);
}

export async function fetchStreakRanking(): Promise<StreakRankRow[]> {
  const { data, error } = await supabase
    .from("profiles")
    .select("id, name, nivel, streak_atual")
    .gt("streak_atual", 0)
    .order("streak_atual", { ascending: false })
    .limit(50);

  if (error) throw new Error(error.message);
  return (data ?? []) as StreakRankRow[];
}

export async function fetchWeeklyRanking(): Promise<WeeklyRankRow[]> {
  const { data, error } = await supabase
    .from("ranking_semana")
    .select("id, name, nivel, estacoes_semana")
    .limit(50);

  if (error) throw new Error(error.message);
  return (data ?? []) as WeeklyRankRow[];
}
