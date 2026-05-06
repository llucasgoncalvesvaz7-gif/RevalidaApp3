import { useTraining } from "@/contexts/TrainingContext";
import { Clock } from "lucide-react";

function fmt(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

export function StationTimer() {
  const { remainingSec, status, config } = useTraining();
  const total = (config?.tempoMin ?? 0) * 60;
  const pct = total > 0 ? Math.max(0, Math.min(100, (remainingSec / total) * 100)) : 0;
  const danger = remainingSec <= 60 && status === "running";

  return (
    <div className="flex items-center gap-3 px-3 py-2 rounded-xl backdrop-blur-md bg-card/70 border border-border/60 shadow-sm">
      <div
        className={`w-9 h-9 rounded-lg flex items-center justify-center ${
          danger
            ? "bg-red-500/15 text-red-600 dark:text-red-400 animate-pulse"
            : "bg-primary/10 text-primary"
        }`}
      >
        <Clock className="w-4 h-4" />
      </div>
      <div className="flex flex-col min-w-[64px]">
        <span
          className={`text-base font-bold tabular-nums leading-none ${
            danger ? "text-red-600 dark:text-red-400" : ""
          }`}
        >
          {fmt(Math.max(0, remainingSec))}
        </span>
        <span className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground mt-1">
          {status === "ended" ? "Encerrada" : "Restante"}
        </span>
      </div>
      <div className="hidden sm:block w-24 h-1.5 rounded-full bg-muted overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${
            danger ? "bg-red-500" : "gradient-primary"
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
