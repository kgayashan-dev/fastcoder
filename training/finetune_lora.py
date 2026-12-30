"""Fine-tune an open code model with LoRA, then merge the result for serving.

    python training/finetune_lora.py --qlora                             # NVIDIA GPU
    python training/finetune_lora.py --base Qwen/Qwen2.5-Coder-7B-Instruct --qlora
"""

import argparse

import torch
from datasets import load_dataset
from peft import AutoPeftModelForCausalLM, LoraConfig
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
from trl import SFTConfig, SFTTrainer


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", default="Qwen/Qwen2.5-Coder-1.5B-Instruct")
    parser.add_argument("--data", default="data")
    parser.add_argument("--out", default="model")
    parser.add_argument("--epochs", type=float, default=1)
    parser.add_argument("--max-steps", type=int, default=-1, help="stop early, for a quick trial")
    parser.add_argument("--batch", type=int, default=2)
    parser.add_argument("--accumulate", type=int, default=8)
    parser.add_argument("--max-length", type=int, default=2048)
    parser.add_argument("--rank", type=int, default=16)
    parser.add_argument("--lr", type=float, default=1e-4)
    parser.add_argument("--qlora", action="store_true", help="load the base model in 4 bits to save memory")
    args = parser.parse_args()

    cuda = torch.cuda.is_available()
    if args.qlora and not cuda:
        raise SystemExit("--qlora needs an NVIDIA GPU. Leave it out, or use a cloud GPU.")
    bf16 = cuda and torch.cuda.is_bf16_supported()
    dtype = torch.bfloat16 if bf16 else torch.float16 if cuda else torch.float32
    quantization = BitsAndBytesConfig(
        load_in_4bit=True, bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=dtype, bnb_4bit_use_double_quant=True,
    ) if args.qlora else None

    tokenizer = AutoTokenizer.from_pretrained(args.base)
    model = AutoModelForCausalLM.from_pretrained(
        args.base, dtype=dtype, quantization_config=quantization,
        device_map={"": 0} if cuda else None,
    )
    data = load_dataset("json", data_files={
        "train": f"{args.data}/train.jsonl", "valid": f"{args.data}/valid.jsonl"})

    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=data["train"],
        eval_dataset=data["valid"],
        peft_config=LoraConfig(
            r=args.rank, lora_alpha=2 * args.rank, lora_dropout=0.05,
            target_modules="all-linear", task_type="CAUSAL_LM",
        ),
        # The data has "prompt" and "completion", so only the reply is learned.
        args=SFTConfig(
            output_dir=f"{args.out}/adapter",
            num_train_epochs=args.epochs,
            max_steps=args.max_steps,
            per_device_train_batch_size=args.batch,
            per_device_eval_batch_size=args.batch,
            gradient_accumulation_steps=args.accumulate,
            gradient_checkpointing=cuda,
            learning_rate=args.lr,
            lr_scheduler_type="cosine",
            max_length=args.max_length,
            bf16=bf16,
            fp16=cuda and not bf16,
            logging_steps=10,
            eval_strategy="epoch",
            save_strategy="epoch",
            save_total_limit=2,
            report_to="none",
        ),
    )
    print("Before training:", trainer.evaluate()["eval_loss"])
    trainer.train()
    print("After training:", trainer.evaluate()["eval_loss"])
    trainer.save_model()

    del trainer, model
    if cuda:
        torch.cuda.empty_cache()
    merged = AutoPeftModelForCausalLM.from_pretrained(f"{args.out}/adapter", dtype=dtype).merge_and_unload()
    merged.save_pretrained(f"{args.out}/merged")
    tokenizer.save_pretrained(f"{args.out}/merged")
    print(f"Saved the model to {args.out}/merged")


if __name__ == "__main__":
    main()
