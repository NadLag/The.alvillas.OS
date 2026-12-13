# Cash retained by the collector for expenses

F-FIN-11 and F-FIN-12 extend ADR 0269 under handbook G.3(9) and the cash collection example in the specification.

A partial deposit reduces a receipt’s outstanding custody by the amount actually delivered. Any remaining amount stays with the collector. When an authorized operator assigns some of that balance to expenses, a separate `CUSTODY_RETENTION` transfer credits the receipt’s custody account and debits the same collector’s linked staff wallet. The collector still holds the cash. The movement creates no expense, earnings or change of ownership. A later purchase follows the existing expense and approval workflow. Unused funds can return through the wallet return workflow.

The original collection, financial accounts and wallet each require independent authority. The transfer form identifies the destination and requires explicit confirmation for retention. Both custody movements use the same receipt balance, transaction locks, recovery nonce, append-only audit and exact reversal rules. Financial attachments and audit history require the wallet grant when a posting touches that wallet.

The forward migration extends the existing journal check. It binds the receiving wallet to the original collector and organization and preserves the checks for company handovers, currency precision, authorization evidence and the remaining balance. It changes no prior movements or balances.
