export function Transfer() {
  return (
    <section>
      <h1>Transferir</h1>
      <form>
        <label htmlFor="amount">Valor</label>
        <input id="amount" defaultValue="R$ 1.250,00" />
        <button className="button primary" type="button">Revisar transferência</button>
      </form>
    </section>
  );
}
