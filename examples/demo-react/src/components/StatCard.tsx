export function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <article className="card">
      <h2>{label}</h2>
      <p className="metric">{value}</p>
    </article>
  );
}
