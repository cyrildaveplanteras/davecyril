// Entity contracts for synchronizing business rows.
//
// Payloads use business column names for ordinary fields and companion UUID
// fields for foreign keys (for example remittance_uuid instead of the local
// RemittanceId). Local integer ids and user-account ids never travel:
//
//   - the applier resolves *_uuid references against the local database and
//     writes the local integer foreign key;
//   - user columns such as CreatedBy, EncoderId, and ProcessedBy are not in the
//     payload, so a package from another installation can never impersonate a
//     local user.
//
// `scope` controls branch isolation:
//   branch    row carries an ownership column; a branch installation may only
//             write its own rows
//   financial branch-owned; posted financial rows are append-only and
//             corrections need reversal events (draft remittances stay mutable)
//   global    shared reference data; a branch may edit only rows it originated
//   owner     owner-maintained reference data (branches table)
//
// The metadata is static and is also used to validate payload keys and types.
// It is not wired into main.js; sync.enabled stays false.

const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const CONTRACTS = {
  member: {
    table: 'members',
    pk: 'Id',
    scope: 'branch',
    ownershipColumn: 'branch_id',
    appendOnly: false,
    ownerOnly: false,
    originScoped: false,
    columns: {
      af_no: 'string',
      registration_date: 'date',
      renewal_date: 'date',
      last_renewed_date: 'date',
      district: 'string',
      membership_status: 'string',
      honorary_years_completed: 'integer',
      honorary_start_date: 'date',
      membership_fee: 'numeric',
      msc: 'numeric',
      hda_balance: 'numeric',
      overall_payment: 'numeric',
      Savings: 'numeric',
      full_name: 'string',
      birth_date: 'date',
      age: 'integer',
      gender: 'string',
      occupation: 'string',
      religion: 'string',
      province_id: 'integer',
      municipality_id: 'integer',
      barangay_id: 'integer',
      house_no: 'string',
      street: 'text',
      complete_address: 'text',
      address: 'text',
      civil_status: 'string',
      contact_no: 'string',
      family_rep_name: 'string',
      family_rep_birthdate: 'date',
      family_rep_age: 'integer',
      family_rep_gender: 'string',
      family_rep_contact: 'string',
      branch_id: 'integer',
      member_status: 'string',
      Notes: 'text',
      sitio: 'string',
      mf_locked: 'boolean',
      mf_locked_amount: 'numeric',
      mf_locked_at: 'date',
    },
    refs: {
      barangay_coordinator_uuid: {
        column: 'barangay_coordinator_id',
        entityType: 'barangay_coordinator',
        required: false,
      },
      sales_coordinator_uuid: {
        column: 'sales_coordinator_id',
        entityType: 'sales_coordinator',
        required: false,
      },
    },
    required: ['af_no', 'registration_date', 'full_name'],
    unique: [{ fields: ['af_no'], label: 'af_no' }],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  remittance: {
    table: 'remittances',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: 'BranchId',
    appendOnly: true,
    // A remittance is mutable only while it is still a Draft. Once posted as
    // Completed it is a financial record: a later UPDATE becomes a conflict that
    // needs a reversal/adjustment, never a silent overwrite. Unknown statuses
    // are treated as posted.
    mutableWhen: { column: 'Status', values: ['Draft'] },
    ownerOnly: false,
    originScoped: false,
    columns: {
      RemittanceNo: 'string',
      DateDeposit: 'date',
      TotalDeposit: 'numeric',
      PreparedBy: 'string',
      VerifiedBy: 'string',
      BranchId: 'integer',
      Status: 'string',
    },
    refs: {},
    // A remittance travels as one aggregate: the header plus its detail rows,
    // and each detail carries its commission rows. This avoids child-row churn
    // on every save (the desktop app deletes and reinserts details).
    aggregate: {
      details: {
        entityType: 'remittance_detail',
        foreignKey: 'RemittanceId',
        children: {
          commissions: {
            entityType: 'commission_transaction',
            foreignKey: 'RemittanceId',
            parentForeignKey: 'RemittanceDetailId',
            omitRefs: ['remittance_detail_uuid'],
          },
        },
      },
    },
    required: ['RemittanceNo', 'DateDeposit'],
    unique: [{ fields: ['RemittanceNo'], label: 'RemittanceNo' }],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  remittance_detail: {
    table: 'remittance_details',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'remittance_uuid', entityType: 'remittance', column: 'BranchId' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      AFNo: 'string',
      MemberName: 'string',
      SalesCoordinator: 'string',
      MF: 'numeric',
      MSC: 'numeric',
      HDA: 'numeric',
      Savings: 'numeric',
      Total: 'numeric',
      COM: 'numeric',
      NetDeposit: 'numeric',
    },
    refs: {
      remittance_uuid: { column: 'RemittanceId', entityType: 'remittance', required: true },
      member_uuid: { column: 'MemberId', entityType: 'member', required: false },
    },
    required: [],
    unique: [],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: null,
  },

  member_renewal: {
    table: 'member_renewals',
    pk: 'id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'member_uuid', entityType: 'member', column: 'branch_id' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      mf: 'numeric',
      renewed_at: 'date',
    },
    refs: {
      member_uuid: { column: 'member_id', entityType: 'member', required: true },
      remittance_uuid: { column: 'remittance_id', entityType: 'remittance', required: true },
      remittance_detail_uuid: {
        column: 'remittance_detail_id',
        entityType: 'remittance_detail',
        required: false,
      },
    },
    required: ['mf', 'renewed_at'],
    unique: [{ fields: ['member_id', 'remittance_id'], label: 'member_id,remittance_id' }],
    createdAtColumn: 'created_at',
    updatedAtColumn: null,
  },

  commission_transaction: {
    table: 'commission_transactions',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'remittance_uuid', entityType: 'remittance', column: 'BranchId' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      MSCAmount: 'numeric',
      CommissionRate: 'numeric',
      CommissionAmount: 'numeric',
      NetMSCAmount: 'numeric',
      TransactionDate: 'date',
      Status: 'string',
      MSCDepositCount: 'integer',
    },
    refs: {
      sales_coordinator_uuid: {
        column: 'SalesCoordinatorId',
        entityType: 'sales_coordinator',
        required: false,
      },
      member_uuid: { column: 'MemberId', entityType: 'member', required: false },
      remittance_uuid: { column: 'RemittanceId', entityType: 'remittance', required: true },
      remittance_detail_uuid: {
        column: 'RemittanceDetailId',
        entityType: 'remittance_detail',
        required: false,
      },
    },
    required: ['TransactionDate'],
    unique: [],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  damayan_deduction: {
    table: 'damayan_deductions',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'member_uuid', entityType: 'member', column: 'branch_id' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      Amount: 'numeric',
      DeductedAt: 'timestamp',
    },
    refs: {
      death_case_uuid: { column: 'DeathCaseId', entityType: 'death_case', required: true },
      member_uuid: { column: 'MemberId', entityType: 'member', required: true },
    },
    required: [],
    unique: [],
    createdAtColumn: null,
    updatedAtColumn: null,
  },

  hda_deduction: {
    table: 'hda_deductions',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'member_uuid', entityType: 'member', column: 'branch_id' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      Amount: 'numeric',
      Reason: 'string',
      DeductedAt: 'timestamp',
    },
    refs: {
      member_uuid: { column: 'MemberId', entityType: 'member', required: true },
    },
    required: [],
    unique: [],
    createdAtColumn: null,
    updatedAtColumn: null,
  },

  death_case: {
    table: 'death_cases',
    pk: 'Id',
    scope: 'financial',
    ownershipColumn: null,
    ownershipRef: { payloadKey: 'member_uuid', entityType: 'member', column: 'branch_id' },
    appendOnly: true,
    ownerOnly: false,
    originScoped: false,
    columns: {
      DeceasedName: 'string',
      DateOfDeath: 'date',
      CauseOfDeath: 'string',
      Beneficiary: 'string',
      TotalMembersAffected: 'integer',
      TotalDeduction: 'numeric',
      BenefitAmount: 'numeric',
      ProcessedAt: 'timestamp',
    },
    refs: {
      member_uuid: { column: 'MemberId', entityType: 'member', required: false },
    },
    // A death case travels as one aggregate: the header plus every damayan
    // deduction it created. The affected-member set is explicit, so a peer never
    // recomputes it from its own active members.
    aggregate: {
      deductions: {
        entityType: 'damayan_deduction',
        foreignKey: 'DeathCaseId',
      },
    },
    required: ['DeceasedName'],
    unique: [],
    createdAtColumn: null,
    updatedAtColumn: null,
  },

  sales_coordinator: {
    table: 'sales_coordinators',
    pk: 'Id',
    scope: 'global',
    ownershipColumn: null,
    appendOnly: false,
    ownerOnly: false,
    originScoped: true,
    columns: {
      FullName: 'string',
      AssignedArea: 'string',
      ContactNumber: 'string',
      Email: 'string',
      ProfilePicture: 'text',
      Status: 'string',
    },
    refs: {},
    required: ['FullName'],
    unique: [],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  barangay_coordinator: {
    table: 'barangay_coordinators',
    pk: 'Id',
    scope: 'global',
    ownershipColumn: null,
    appendOnly: false,
    ownerOnly: false,
    originScoped: true,
    columns: {
      FullName: 'string',
      BarangayAssigned: 'string',
      ContactNumber: 'string',
      Email: 'string',
      ProfilePicture: 'text',
      Status: 'string',
    },
    refs: {},
    required: ['FullName'],
    unique: [],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  personnel: {
    table: 'personnel',
    pk: 'Id',
    scope: 'branch',
    ownershipColumn: 'BranchId',
    appendOnly: false,
    ownerOnly: false,
    originScoped: false,
    columns: {
      FullName: 'string',
      Position: 'string',
      BranchId: 'integer',
      ContactNo: 'string',
      Email: 'string',
      Status: 'string',
    },
    refs: {},
    required: ['FullName', 'BranchId'],
    unique: [],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },

  branch: {
    table: 'branches',
    pk: 'Id',
    scope: 'owner',
    ownershipColumn: null,
    appendOnly: false,
    ownerOnly: true,
    originScoped: false,
    columns: {
      Code: 'string',
      Name: 'string',
      Address: 'text',
      ContactNo: 'string',
      Status: 'string',
    },
    refs: {},
    required: ['Code', 'Name', 'Address'],
    unique: [{ fields: ['Code'], label: 'Code' }],
    createdAtColumn: 'CreatedAt',
    updatedAtColumn: 'UpdatedAt',
  },
};

const ENTITY_TYPES = new Set(SYNC_ENTITY_DEFS.map((def) => def.entityType));
const PAYLOAD_TYPES = new Set(['string', 'text', 'date', 'timestamp', 'numeric', 'integer', 'boolean']);

for (const [entityType, contract] of Object.entries(CONTRACTS)) {
  if (!ENTITY_TYPES.has(entityType)) {
    throw new Error(`Entity contract ${entityType} is not a synchronized entity.`);
  }
  for (const type of Object.values(contract.columns)) {
    if (!PAYLOAD_TYPES.has(type)) {
      throw new Error(`Entity contract ${entityType} uses unknown type ${type}.`);
    }
  }
  for (const [aggregateKey, spec] of Object.entries(contract.aggregate || {})) {
    if (!CONTRACTS[spec.entityType]) {
      throw new Error(`Entity contract ${entityType}.${aggregateKey} has an unknown child type.`);
    }
    for (const [nestedKey, nested] of Object.entries(spec.children || {})) {
      if (!CONTRACTS[nested.entityType]) {
        throw new Error(
          `Entity contract ${entityType}.${aggregateKey}.${nestedKey} has an unknown child type.`
        );
      }
    }
  }
}

function getContract(entityType) {
  const contract = CONTRACTS[entityType];
  if (!contract) throw new Error(`Unknown synchronized entity type: ${JSON.stringify(entityType)}.`);
  return contract;
}

function payloadKeys(contract) {
  return [...Object.keys(contract.columns), ...Object.keys(contract.refs), 'createdAt'];
}

function columnName(payloadKey) {
  return payloadKey === 'createdAt' ? 'createdAt' : payloadKey;
}

module.exports = {
  CONTRACTS,
  PAYLOAD_TYPES,
  getContract,
  payloadKeys,
  columnName,
};
