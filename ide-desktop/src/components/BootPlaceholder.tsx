export function BootPlaceholder() {
  return (
    <main className="boot-placeholder" role="status" aria-label="正在加载工作区" aria-busy="true">
      <aside className="boot-rail" aria-hidden="true">
        <div className="boot-brand"><i /><b /></div>
        <div className="boot-workspace" />
        <div className="boot-nav"><i /><i /><i /></div>
        <div className="boot-history"><b /><i /><i /><i /><i /><i /></div>
        <div className="boot-footer" />
      </aside>
      <section className="boot-page" aria-hidden="true"><div className="boot-topbar" /><div className="boot-composer" /></section>
    </main>
  );
}
