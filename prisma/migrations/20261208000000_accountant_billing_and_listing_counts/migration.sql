-- The accountant role, payment checks and refund approvals, rent invoices, and daily listing counts.

-- AlterTable
ALTER TABLE `CasePayment` ADD COLUMN `approval` ENUM('Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'Approved',
    ADD COLUMN `approvalNote` VARCHAR(300) NULL,
    ADD COLUMN `approvedAt` DATETIME(3) NULL,
    ADD COLUMN `approvedById` VARCHAR(191) NULL,
    ADD COLUMN `check` ENUM('Unchecked', 'Confirmed', 'Disputed') NOT NULL DEFAULT 'Unchecked',
    ADD COLUMN `checkedAt` DATETIME(3) NULL,
    ADD COLUMN `checkedById` VARCHAR(191) NULL,
    ADD COLUMN `statementRef` VARCHAR(120) NULL;

-- AlterTable
ALTER TABLE `UserRole` DROP PRIMARY KEY,
    MODIFY `role` ENUM('user', 'tenant', 'owner', 'admin', 'accountant', 'super_admin') NOT NULL,
    ADD PRIMARY KEY (`userId`, `role`);

-- CreateTable
CREATE TABLE `Invoice` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceNumber` INTEGER NOT NULL AUTO_INCREMENT,
    `tenancyId` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `period` VARCHAR(7) NULL,
    `title` VARCHAR(160) NOT NULL,
    `issueDate` DATE NOT NULL,
    `dueDate` DATE NOT NULL,
    `status` ENUM('Open', 'PartiallyPaid', 'Paid', 'Void') NOT NULL DEFAULT 'Open',
    `total` DECIMAL(12, 2) NOT NULL,
    `paidTotal` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `note` TEXT NULL,
    `voidReason` VARCHAR(300) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Invoice_invoiceNumber_key`(`invoiceNumber`),
    INDEX `Invoice_status_dueDate_idx`(`status`, `dueDate`),
    INDEX `Invoice_tenantId_idx`(`tenantId`),
    UNIQUE INDEX `Invoice_tenancyId_period_key`(`tenancyId`, `period`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `InvoiceItem` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `kind` ENUM('rent', 'association_dues', 'utility', 'service', 'late_fee', 'deposit', 'adjustment') NOT NULL,
    `label` VARCHAR(160) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `InvoiceItem_invoiceId_idx`(`invoiceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `InvoicePayment` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `method` ENUM('gcash', 'maya', 'bank', 'cash', 'other') NOT NULL,
    `reference` VARCHAR(120) NULL,
    `note` VARCHAR(300) NULL,
    `receivedAt` DATE NOT NULL,
    `recordedById` VARCHAR(191) NOT NULL,
    `check` ENUM('Unchecked', 'Confirmed', 'Disputed') NOT NULL DEFAULT 'Unchecked',
    `checkedById` VARCHAR(191) NULL,
    `checkedAt` DATETIME(3) NULL,
    `statementRef` VARCHAR(120) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `InvoicePayment_invoiceId_idx`(`invoiceId`),
    INDEX `InvoicePayment_check_idx`(`check`),
    INDEX `InvoicePayment_receivedAt_idx`(`receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `UnitStatDaily` (
    `unitId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `impressions` INTEGER NOT NULL DEFAULT 0,
    `views` INTEGER NOT NULL DEFAULT 0,

    INDEX `UnitStatDaily_day_idx`(`day`),
    PRIMARY KEY (`unitId`, `day`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `CasePayment_approval_idx` ON `CasePayment`(`approval`);

-- CreateIndex
CREATE INDEX `CasePayment_check_idx` ON `CasePayment`(`check`);

-- AddForeignKey
ALTER TABLE `CasePayment` ADD CONSTRAINT `CasePayment_approvedById_fkey` FOREIGN KEY (`approvedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CasePayment` ADD CONSTRAINT `CasePayment_checkedById_fkey` FOREIGN KEY (`checkedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Invoice` ADD CONSTRAINT `Invoice_tenancyId_fkey` FOREIGN KEY (`tenancyId`) REFERENCES `Tenancy`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Invoice` ADD CONSTRAINT `Invoice_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Invoice` ADD CONSTRAINT `Invoice_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoiceItem` ADD CONSTRAINT `InvoiceItem_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `Invoice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoicePayment` ADD CONSTRAINT `InvoicePayment_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `Invoice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoicePayment` ADD CONSTRAINT `InvoicePayment_recordedById_fkey` FOREIGN KEY (`recordedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoicePayment` ADD CONSTRAINT `InvoicePayment_checkedById_fkey` FOREIGN KEY (`checkedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `UnitStatDaily` ADD CONSTRAINT `UnitStatDaily_unitId_fkey` FOREIGN KEY (`unitId`) REFERENCES `Unit`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

