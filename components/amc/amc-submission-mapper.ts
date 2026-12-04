import { calculateAmcTotals, computeServiceRowPrice } from "./amc-pricing";
import { emptyPriceListRow, getDefaultEndDate } from "./amc-constants";
import type {
  AmcDocumentSource,
  AmcDocumentType,
  AmcFormData,
  AmcSubmissionCustomer,
  AmcSubmissionProperty,
  AmcSubmissionServiceRow,
} from "./amc-types";

/**
 * Builds the API payload for a submission.
 *
 * Status is not part of the payload at all. Under v2 it is owned by the
 * approval route (FR5.1-FR5.3): an autosave must never move a submission
 * through the workflow, and a client-settable status would let an owner
 * skip the approver entirely.
 */
export function formDataToSubmissionPayload(
  data: AmcFormData,
  generatedDocuments?: AmcDocumentType[],
) {
  const services: AmcSubmissionServiceRow[] = data.serviceRows.map((row) => ({
    ...row,
    basePrice: row.basePrice ?? null,
    price: computeServiceRowPrice(row),
  }));
  const totals = calculateAmcTotals(data);

  const property: AmcSubmissionProperty = {
    propertyCategory: data.propertyCategory,
    unitType: data.unitType,
    propertyAddress: data.propertyAddress,
    propertyDetail: data.propertyDetail,
    ...(data.propertyType ? { propertyType: data.propertyType } : {}),
  };

  const customer: AmcSubmissionCustomer = {
    customerName: data.customerName,
    customerId: data.customerId,
    customerPhone: data.customerPhone,
    customerEmail: data.customerEmail,
    coordinationContacts: data.coordinationContacts,
    startDate: data.startDate,
    endDate: data.endDate,
    contractType: data.contractType,
    paymentTerms: data.paymentTerms,
    proposalNumber: data.proposalNumber,
  };

  /* FR3.1 */
  const documentOptions = {
    optionalSections: data.optionalSections,
    priceListRows: data.priceListRows,
    fixedPriceRates: data.fixedPriceRates,
    accountManagers: data.accountManagers,
    clauseOverrides: data.clauseOverrides,
    scopeOverrides: data.scopeOverrides,
  };

  return {
    property,
    customer,
    document_options: documentOptions,
    services,
    discount_percent: totals.discountPercent,
    discount_amount: totals.discountAmount,
    final_price: totals.finalPrice,
    generated_documents: generatedDocuments,
    ...(data.customerRecordId !== undefined ? { customer_id: data.customerRecordId } : {}),
    ...(data.propertyRecordId !== undefined ? { property_id: data.propertyRecordId } : {}),
    ...(data.paymentPlan
      ? { payment_plan: data.paymentPlan, payment_plan_custom: data.paymentPlan === "custom" ? (data.paymentPlanCustom ?? null) : null }
      : {}),
  };
}

export function submissionToFormData(submission: AmcDocumentSource): AmcFormData {
  return {
    propertyCategory: submission.property.propertyCategory,
    unitType: submission.property.unitType,
    propertyAddress: submission.property.propertyAddress,
    propertyDetail: submission.property.propertyDetail,
    propertyType: submission.property.propertyType,
    /* FR3.3: basePrice has to come back too, or reopening a submission
       silently blanks every price the team entered. */
    serviceRows: submission.services.map(
      ({ serviceId, included, units, frequency, basePrice, free, equipment, customName, customScope, rateItemId, standardRate, floorRate, promotionId, promotionPercent, belowFloor, rateOverride, rateOverrideReason, rateOverrideBy }) => ({
        serviceId,
        included,
        units,
        frequency,
        // DEV-261. Absent on anything saved before it existed.
        equipment: equipment ?? "",
        // DEV-260: only a custom service carries these.
        ...(customName !== undefined ? { customName } : {}),
        ...(customScope !== undefined ? { customScope } : {}),
        rateItemId,
        standardRate,
        floorRate,
        promotionId,
        promotionPercent,
        belowFloor,
        ...(rateOverride ? { rateOverride: true } : {}),
        /* Kept on reopening (29 Nov 2026): without them a rate above the card could not be submitted again. */
        ...(rateOverride && rateOverrideReason ? { rateOverrideReason } : {}),
        ...(rateOverride && rateOverrideBy ? { rateOverrideBy } : {}),
        /*
          A submission saved before free rows existed has no flag, and a
          priced row must not come back as a giveaway. False is the right
          reading of its absence: everything saved then carried a price.
        */
        free: free === true,
        basePrice: basePrice ?? undefined,
      }),
    ),
    discountPercent: Number(submission.discount_percent) || 0,
    /*
      FR3.3. Older submissions predate these fields, so each falls back to
      the same default a new proposal starts from -- reopening one must
      not crash on a missing key, and must not silently switch a section
      on either.
    */
    optionalSections: submission.document_options?.optionalSections ?? {
      supplyInstallPriceList: false,
      additionalFixedPriceServices: false,
    },
    priceListRows: submission.document_options?.priceListRows?.length
      ? submission.document_options.priceListRows
      : [emptyPriceListRow(), emptyPriceListRow(), emptyPriceListRow()],
    fixedPriceRates: submission.document_options?.fixedPriceRates ?? [],
    // DEV-263. None on a proposal saved before wording could be edited.
    clauseOverrides: submission.document_options?.clauseOverrides ?? {},
    scopeOverrides: submission.document_options?.scopeOverrides ?? {},
    accountManagers: submission.document_options?.accountManagers ?? [
      { name: "", phone: "" },
      { name: "", phone: "" },
    ],
    /* The contract's coverage terms, for the contract document only. */
    ...(submission.document_options?.entitlementTerms
      ? { entitlementTerms: submission.document_options.entitlementTerms }
      : {}),
    customerRecordId: submission.customer_id ?? null,
    propertyRecordId: submission.property_id ?? null,
    recordsLocked: Boolean(("enquiry_id" in submission && submission.enquiry_id) || ("from_site_visit" in submission && submission.from_site_visit)),
    customerName: submission.customer.customerName,
    customerId: submission.customer.customerId ?? "",
    customerPhone: submission.customer.customerPhone,
    customerEmail: submission.customer.customerEmail,
    coordinationContacts: submission.customer.coordinationContacts,
    startDate: submission.customer.startDate,
    endDate:
      submission.customer.endDate ??
      getDefaultEndDate(submission.customer.startDate),
    paymentTerms: submission.customer.paymentTerms,
    /* Not chosen before DEV-500: the wizard asks for it on the next edit. */
    contractType: submission.customer.contractType as AmcFormData["contractType"],
    paymentPlan: submission.payment_plan ?? undefined,
    paymentPlanCustom: submission.payment_plan_custom ?? null,
    proposalNumber: submission.customer.proposalNumber,
    contractNumber: submission.contract_number ?? undefined,
    submissionId: submission.id ?? "",
  };
}
