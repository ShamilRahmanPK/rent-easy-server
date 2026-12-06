-- AlterTable
ALTER TABLE `CasePayment` MODIFY `check` ENUM('Unchecked', 'Confirmed', 'Disputed', 'Claimed') NOT NULL DEFAULT 'Unchecked';

-- AlterTable
ALTER TABLE `InvoicePayment` MODIFY `check` ENUM('Unchecked', 'Confirmed', 'Disputed', 'Claimed') NOT NULL DEFAULT 'Unchecked';

-- CreateTable
CREATE TABLE `Payout` (
    `id` VARCHAR(191) NOT NULL,
    `number` INTEGER NOT NULL AUTO_INCREMENT,
    `ownerId` VARCHAR(191) NOT NULL,
    `period` VARCHAR(7) NOT NULL,
    `status` ENUM('Draft', 'Paid') NOT NULL DEFAULT 'Draft',
    `rent` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `fee` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `adjustments` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `net` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `method` ENUM('gcash', 'maya', 'bank', 'cash', 'other') NULL,
    `reference` VARCHAR(120) NULL,
    `paidAt` DATE NULL,
    `paidById` VARCHAR(191) NULL,
    `note` VARCHAR(300) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Payout_number_key`(`number`),
    INDEX `Payout_status_period_idx`(`status`, `period`),
    UNIQUE INDEX `Payout_ownerId_period_key`(`ownerId`, `period`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PayoutLine` (
    `id` VARCHAR(191) NOT NULL,
    `payoutId` VARCHAR(191) NOT NULL,
    `kind` ENUM('rent', 'fee', 'adjustment') NOT NULL,
    `label` VARCHAR(200) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `tenancyId` VARCHAR(191) NULL,
    `invoicePaymentId` VARCHAR(191) NULL,

    UNIQUE INDEX `PayoutLine_invoicePaymentId_key`(`invoicePaymentId`),
    INDEX `PayoutLine_payoutId_idx`(`payoutId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Payout` ADD CONSTRAINT `Payout_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Payout` ADD CONSTRAINT `Payout_paidById_fkey` FOREIGN KEY (`paidById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PayoutLine` ADD CONSTRAINT `PayoutLine_payoutId_fkey` FOREIGN KEY (`payoutId`) REFERENCES `Payout`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PayoutLine` ADD CONSTRAINT `PayoutLine_invoicePaymentId_fkey` FOREIGN KEY (`invoicePaymentId`) REFERENCES `InvoicePayment`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
