import { MetricRow } from '../components/AppShell';

export function Dashboard() {
  return (
    <section>
      <h1>Visão geral</h1>
      <p className="muted">Sexta-feira, 12 de dezembro de 2026</p>
      <MetricRow />
      <h2 className="section-title">Movimentações recentes</h2>
      <table>
        <thead>
          <tr><th>Descrição</th><th>Valor</th></tr>
        </thead>
        <tbody>
          <tr><td>Transferência recebida</td><td>+ R$ 8.400,00</td></tr>
          <tr><td>Mercado Pinheiro</td><td>− R$ 412,90</td></tr>
        </tbody>
      </table>
      <button className="button primary">Transferir agora</button>
    </section>
  );
}
