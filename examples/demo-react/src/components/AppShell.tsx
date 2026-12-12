import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { StatCard } from './StatCard';

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="shell">
      <aside className="rail">
        <strong>Orbit</strong>
        <nav aria-label="Principal">
          <Link to="/">Visão geral</Link>
          <Link to="/accounts">Contas</Link>
          <Link to="/transfer">Transferir</Link>
        </nav>
      </aside>
      <main>{children}</main>
    </div>
  );
}

export function MetricRow() {
  return (
    <div className="metrics">
      <StatCard label="Saldo" value="R$ 42.380,55" />
      <StatCard label="Recebido" value="R$ 18.200,00" />
      <StatCard label="Gasto" value="R$ 9.740,12" />
    </div>
  );
}
