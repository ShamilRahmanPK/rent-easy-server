-- AlterTable
ALTER TABLE `Tenancy` ADD COLUMN `noticeGivenAt` DATETIME(3) NULL,
    ADD COLUMN `noticeReason` VARCHAR(300) NULL,
    ADD COLUMN `renewalAskedAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `DepositReturn` (
    `id` VARCHAR(191) NOT NULL,
    `tenancyId` VARCHAR(191) NOT NULL,
    `held` DECIMAL(12, 2) NOT NULL,
    `deductions` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `refund` DECIMAL(12, 2) NOT NULL,
    `dueDate` DATE NOT NULL,
    `status` ENUM('Proposed', 'Paid') NOT NULL DEFAULT 'Proposed',
    `note` VARCHAR(300) NULL,
    `method` ENUM('gcash', 'maya', 'bank', 'cash', 'other') NULL,
    `reference` VARCHAR(120) NULL,
    `paidAt` DATE NULL,
    `paidById` VARCHAR(191) NULL,
    `proposedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `DepositReturn_tenancyId_key`(`tenancyId`),
    INDEX `DepositReturn_status_dueDate_idx`(`status`, `dueDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DepositDeduction` (
    `id` VARCHAR(191) NOT NULL,
    `returnId` VARCHAR(191) NOT NULL,
    `label` VARCHAR(160) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,

    INDEX `DepositDeduction_returnId_idx`(`returnId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `DepositReturn` ADD CONSTRAINT `DepositReturn_tenancyId_fkey` FOREIGN KEY (`tenancyId`) REFERENCES `Tenancy`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DepositReturn` ADD CONSTRAINT `DepositReturn_paidById_fkey` FOREIGN KEY (`paidById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DepositReturn` ADD CONSTRAINT `DepositReturn_proposedById_fkey` FOREIGN KEY (`proposedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DepositDeduction` ADD CONSTRAINT `DepositDeduction_returnId_fkey` FOREIGN KEY (`returnId`) REFERENCES `DepositReturn`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
