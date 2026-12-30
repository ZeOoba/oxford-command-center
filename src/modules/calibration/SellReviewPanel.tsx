// src/modules/calibration/SellReviewPanel.tsx
//
// What a suggested Sell grade rests on, shown inside ResolveDialog so a person can check it before
// recording: the NOI/SF of every property compared, or why there is no suggestion.
import type { SellReview } from '@contracts/warehouse';

export function SellReviewPanel({ review, propertyId }: { review: SellReview; propertyId: string }) {
  const { suggestedHit, year, basis, peers, problems } = review;
  return (
    <div className="flex flex-col gap-2 rounded-md px-3 py-2 text-2xs" role="note" aria-label="Suggested grade"
      style={{ background: 'var(--surface-raised)', color: 'var(--text-secondary)', border: '1px solid var(--border-strong)' }}>
      <div className="text-xs" style={{ color: 'var(--text-primary)' }}>
        {suggestedHit === null
          ? 'No suggested grade'
          : `Suggested: ${suggestedHit === 1 ? 'the Sell was right (still bottom quarter)' : 'the Sell was wrong (no longer bottom quarter)'}`}
      </div>
      {problems.length > 0 && (
        <ul className="list-disc pl-4">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
      )}
      {peers.length > 0 && (
        <table className="w-full">
          <caption className="text-left" style={{ color: 'var(--text-tertiary)' }}>{`${year} NOI/SF, ${basis} books`}</caption>
          <tbody>
            {peers.map((p) => (
              <tr key={p.propertyId} style={p.propertyId === propertyId ? { color: 'var(--text-primary)' } : undefined}>
                <th scope="row" className="num text-left font-normal">
                  {p.propertyId}{p.propertyId === propertyId ? ' (this call)' : ''}{p.noLongerOwned ? ' (no longer owned)' : ''}
                </th>
                <td className="num text-right">{p.noiPerSf.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div>
        {`Before you record a grade, check that each property was owned, and its file covers, all of ${year}. Some QuickBooks files do not state their months.`}
      </div>
    </div>
  );
}
