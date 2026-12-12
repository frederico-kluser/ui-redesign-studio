import { StatCard } from '../components/StatCard';

export function Accounts() {
  return (
    <section>
      <h1>Contas</h1>
      <div className="cards">
        <StatCard label="Conta corrente" value="R$ 42.380,55" />
        <StatCard label="Poupança" value="R$ 118.200,00" />
      </div>
    </section>
  );
}
