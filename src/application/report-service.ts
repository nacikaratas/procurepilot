import { Overview, SpendRow, SupplierPerformanceRow, UnitOfWork } from './ports';

export class ReportService {
  constructor(private readonly uow: UnitOfWork) {}

  spend(): Promise<SpendRow[]> {
    return this.uow.read.spendBySupplier();
  }

  supplierPerformance(): Promise<SupplierPerformanceRow[]> {
    return this.uow.read.supplierPerformance();
  }

  overview(): Promise<Overview> {
    return this.uow.read.overview();
  }
}
